"""Recover display coordinates from frozen Foldseek correspondences, never search.

Only exact-version full-atom donors whose CAs reproduce the frozen database
record are eligible for cartoons. Failed geometry is reported, never approximated.
"""
from pathlib import Path
import base64, hashlib, itertools, json, math, os, re, shutil, subprocess, urllib.error, urllib.request
from alphafold_archive import LIMIT, downloads, fetch_v5
from pdb_backbone import BACKBONE, cache_verified, restore_backbone

AA=dict(zip('ALA ARG ASN ASP CYS GLN GLU GLY HIS ILE LEU LYS MET PHE PRO SER THR TRP TYR VAL'.split(),'ARNDCQEGHILKMFPSTWYV'))
def sha(path): return hashlib.sha256(Path(path).read_bytes()).hexdigest()
def ca_records(text):
    import numpy as np
    rows={}
    for line in text.splitlines():
        if line.startswith('ATOM') and line[12:16].strip()=='CA' and line[16] in ' A':
            key=int(line[22:26])
            if key in rows: raise ValueError('Ambiguous chains/residue numbering in coordinate source')
            rows[key]=(line[17:20], np.array([float(line[x:x+8]) for x in (30,38,46)]))
    return rows

def transform_pdb(text,fn):
    import numpy as np
    lines=[]
    for line in text.splitlines():
        if line.startswith(('ATOM','HETATM')):
            xyz=fn(np.array([float(line[x:x+8]) for x in (30,38,46)]))
            line=f'{line[:30]}{xyz[0]:8.3f}{xyz[1]:8.3f}{xyz[2]:8.3f}{line[54:]}'
        lines.append(line)
    return '\n'.join(lines)+'\n'

def pca(text):
    import numpy as np
    points=np.array([v[1] for v in ca_records(text).values()]);center=points.mean(0)
    _,_,v=np.linalg.svd(points-center,full_matrices=False);camera=v.T
    if np.linalg.det(camera)<0:camera[:,-1]*=-1
    return transform_pdb(text,lambda xyz:(xyz-center)@camera)

def domain_positions(hit,query):
    spec=hit.get('query_domain_range')
    if spec:
        positions=[]
        for part in spec.split('_'):
            match=re.fullmatch(r'(\d+)-(\d+)',part)
            if not match:raise ValueError('Invalid frozen domain interval')
            a,b=map(int,match.groups());positions.extend(range(a,b+1))
    else:positions=list(ca_records(query))
    if len(positions)!=hit['query_length']:raise ValueError('Query domain length disagrees with frozen hit')
    return positions

def frozen_pairs(hit,positions):
    q,t=int(hit['query_start']),int(hit['target_start']);pairs=[]
    for a,b in zip(hit['query_aligned'],hit['target_aligned'],strict=True):
        if a!='-' and b!='-':pairs.append((positions[q-1],t))
        q+=a!='-';t+=b!='-'
    if q-1!=hit['query_end'] or t-1!=hit['target_end']:raise ValueError('Frozen alignment endpoint mismatch')
    return pairs

def find_foldseek():
    env=os.environ.get('FOLDSEEK_BIN')
    if env and Path(env).is_file():return env
    local=Path(__file__).resolve().parents[3]/'resources'/'tools'/'bin'/'foldseek'
    if local.is_file():return str(local)
    raise FileNotFoundError('Set FOLDSEEK_BIN to the bound Foldseek executable')

def alphafold_backbone(hit,target,assets,cache_dir):
    full_path=assets/(target+'.pdb')
    # No fallback to a different accession, isoform, fragment, or model version.
    if hit['reference_database']!='swissprot' or not re.fullmatch(r'AF-[A-Z0-9]+(?:-\d+)?-F\d+-model_v\d+',target):
        raise ValueError('Exact full-backbone donor unavailable for this target type')
    url='https://alphafold.ebi.ac.uk/files/'+target+'.pdb'
    origin=assets/(target+'.source.json')
    if not full_path.exists():
        local=cache_dir/full_path.name
        if local.is_file():shutil.copyfile(local,full_path)
        else:
            with downloads.request(local):
                try:
                    with urllib.request.urlopen(url,timeout=15) as response:content=response.read(LIMIT+1)
                except urllib.error.HTTPError as exc:
                    if exc.code not in (403,404,410) or not target.endswith('_v5'):raise
                    content,url=fetch_v5(target)
            if not 0 < len(content) <= LIMIT:raise ValueError('Unexpected AlphaFold coordinate size')
            full_path.write_bytes(content)
            origin.write_text(json.dumps({'url':url,'sha256':sha(full_path)}))
    # An offline copy may originate from a specific member of the EBI tar.
    # Bind that provenance to the bytes actually used, never just the filename.
    for record in (origin,cache_dir/origin.name):
        if not record.is_file():continue
        try:
            saved=json.loads(record.read_text())
        except (ValueError,OSError):
            continue
        if (isinstance(saved,dict) and isinstance(saved.get('url'),str)
                and saved['url'] and saved.get('sha256')==sha(full_path)):
            url=saved['url']
            if record!=origin:origin.write_text(json.dumps({'url':url,'sha256':saved['sha256']}))
            break
    return full_path,url

def verified_backbone(hit, target_ca, assets, cache_dir):
    """Only verified donor coordinates can be reused across reports."""
    import numpy as np
    target = hit['target']
    if hit['reference_database'] == 'pdb':
        path, url = restore_backbone(target, target_ca, assets, cache_dir)
    else:
        path, url = alphafold_backbone(hit, target, assets, cache_dir)
    content = path.read_bytes()
    full = content.decode()
    full_ca = ca_records(full)
    if not target_ca or target_ca.keys() != full_ca.keys() or any(target_ca[r][0] != full_ca[r][0] for r in target_ca):
        raise ValueError('Downloaded full-atom donor differs from frozen residue sequence')
    errors = np.array([np.sum((target_ca[r][1] - full_ca[r][1])**2) for r in target_ca])
    ca_rmsd = float(np.sqrt(np.mean(errors)))
    if not np.isfinite(ca_rmsd) or ca_rmsd >= .002:
        raise ValueError('Full-atom donor does not reproduce frozen CA coordinates')
    if hit['reference_database'] == 'swissprot':
        if errors.max() >= .004**2:
            raise ValueError('AlphaFold donor has a mismatched frozen CA coordinate')
        # The Cα record alone must never be accepted as a full backbone.
        atoms = {r: set() for r in target_ca}
        chains = set()
        for line in full.splitlines():
            if not line.startswith('ATOM  ') or line[16] not in ' A':
                continue
            residue, atom = int(line[22:26]), line[12:16].strip()
            chains.add(line[21])
            if (len(chains) != 1 or line[26] != ' ' or residue not in atoms
                    or line[17:20] != target_ca[residue][0] or atom in atoms[residue]
                    or not all(math.isfinite(float(line[x:x+8])) for x in (30, 38, 46))):
                raise ValueError('Invalid AlphaFold residue or atom')
            atoms[residue].add(atom)
        if any(not BACKBONE.issubset(row) for row in atoms.values()):
            raise ValueError('Incomplete AlphaFold backbone')
        if not (cache_dir / path.name).is_file() and cache_verified(cache_dir / path.name, content):
            source = {'url': url, 'sha256': hashlib.sha256(content).hexdigest()}
            cache_verified(cache_dir / (target + '.source.json'), json.dumps(source).encode())
    return path, url, full, full_ca, ca_rmsd

def prepare_overlay(hit,bundle,query_path,assets):
    import numpy as np
    work=assets/'frozen_alignment'
    if work.exists():shutil.rmtree(work)  # Derived local display DBs, never the bound source DB.
    work.mkdir(parents=True,exist_ok=True)
    binary=find_foldseek();calls=[]
    def run(args):
        command=[binary,*map(str,args)];calls.append(command)
        result=subprocess.run(command,capture_output=True,text=True,timeout=120)
        with (work/'commands.log').open('a') as f:f.write(json.dumps(command)+'\n'+result.stdout+result.stderr+'\n')
        if result.returncode:raise RuntimeError('Frozen coordinate conversion failed; see commands.log')
    runtime=bundle['runtime'];dbkey='foldseek_swissprot_database' if hit['reference_database']=='swissprot' else 'foldseek_pdb_database'
    database=runtime.get(dbkey)
    if not database:raise ValueError('Missing frozen database binding '+dbkey)
    database=str(Path(__file__).resolve().parents[3]/database)
    key=None
    with Path(database+'.lookup').open() as f:
        for line in f:
            fields=line.rstrip().split('\t')
            if len(fields)>1 and fields[1]==hit['target']:key=fields[0];break
    if key is None:raise ValueError('Exact frozen target not found in bound database')
    (work/'target_key.txt').write_text(key+'\n')
    run(['createsubdb',work/'target_key.txt',database,work/'subset','-v','0'])
    run(['convert2pdb',work/'subset',work/'hit_raw.pdb','--pdb-output-mode','0','-v','0'])
    raw=(work/'hit_raw.pdb').read_text();target_ca=ca_records(raw)
    cache_dir=Path(__file__).resolve().parents[3]/'resources'/'databases'/'coordinates'
    full_path,url,full,full_ca,ca_rmsd=verified_backbone(hit,target_ca,assets,cache_dir)
    query=Path(query_path).read_text();qca=ca_records(query);positions=domain_positions(hit,query)
    if any(r not in qca for r in positions):raise ValueError('Query residues missing for frozen domain')
    # Exact frozen sequence correspondence must reproduce both query and target residues.
    qi,ti=int(hit['query_start'])-1,int(hit['target_start'])
    for a,b in zip(hit['query_aligned'],hit['target_aligned'],strict=True):
        if a!='-':
            if AA.get(qca[positions[qi]][0],'X')!=a:raise ValueError('Frozen query alignment does not match input coordinates')
            qi+=1
        if b!='-':
            if AA.get(target_ca[ti][0],'X')!=b:raise ValueError('Frozen hit alignment does not match database coordinates')
            ti+=1
    lookup={r:i+1 for i,r in enumerate(positions)};domain=[]
    for line in query.splitlines():
        if line.startswith('ATOM') and int(line[22:26]) in lookup:
            domain.append(line[:22]+f'{lookup[int(line[22:26])]:4d}'+line[26:])
    (work/'query_domain.pdb').write_text('\n'.join(domain)+'\nEND\n')
    run(['createdb',work/'query_domain.pdb',work/'query_db','--threads','1','-v','0'])
    run(['createdb',work/'hit_raw.pdb',work/'target_db','--threads','1','-v','0'])
    qkey=(work/'query_db.lookup').read_text().split('\t')[0];tkey=(work/'target_db.lookup').read_text().split('\t')[0]
    operations=['M' if a!='-' and b!='-' else 'I' if a!='-' else 'D' for a,b in zip(hit['query_aligned'],hit['target_aligned'],strict=True)]
    cigar=''.join(str(len(list(g)))+op for op,g in itertools.groupby(operations))
    fields=[qkey,tkey,0,0,hit['evalue'],hit['query_start']-1,hit['query_end']-1,hit['query_length'],hit['target_start']-1,hit['target_end']-1,hit['target_length'],cigar]
    (work/'frozen_alignment.tsv').write_text('\t'.join(map(str,fields))+'\n')
    run(['tsv2db',work/'frozen_alignment.tsv',work/'result_db','--output-dbtype','5','-v','0'])
    columns=['query','target','t','u','qaln','taln','qtmscore','ttmscore','alntmscore','rmsd']
    run(['convertalis',work/'query_db',work/'target_db',work/'result_db',work/'restored.tsv','--format-output',','.join(columns),'--threads','1','-v','0'])
    row=dict(zip(columns,(work/'restored.tsv').read_text().strip().split('\t'),strict=True))
    if row['qaln']!=hit['query_aligned'] or row['taln']!=hit['target_aligned']:raise ValueError('Frozen alignment changed')
    for restored,original in [('qtmscore','query_tm_score'),('ttmscore','target_tm_score'),('alntmscore','alignment_tm_score')]:
        if abs(float(row[restored])-hit[original])>.0001:raise ValueError('Native frozen TM score mismatch')
    rotation=np.array(list(map(float,row['u'].split(',')))).reshape(3,3);translation=np.array(list(map(float,row['t'].split(','))))
    pairs=frozen_pairs(hit,positions);qpoints=np.array([qca[a][1] for a,b in pairs]);tpoints=np.array([full_ca[b][1] for a,b in pairs])@rotation.T+translation
    distances=np.linalg.norm(qpoints-tpoints,axis=1);points=np.concatenate([qpoints,tpoints]);center=points.mean(0)
    _,_,axes=np.linalg.svd(points-center,full_matrices=False);camera=axes.T
    if np.linalg.det(camera)<0:camera[:,-1]*=-1
    q=transform_pdb(query,lambda xyz:(xyz-center)@camera);t=transform_pdb(full,lambda xyz:(xyz@rotation.T+translation-center)@camera)
    (assets/'query_full_atoms.pdb').write_text(q);(assets/'hit_full_atoms.pdb').write_text(t)
    np.savetxt(work/'residue_pairs.tsv',np.array(pairs),fmt='%d',delimiter='\t')
    manifest={'method':'Foldseek native t/u from frozen gapped correspondence; no search or realignment',
      'evidenceId':hit['evidence_id'],'frozenHit':hit,'residueCorrespondenceUnchanged':True,
      'querySource':str(query_path),'querySha256':sha(query_path),'hitCoordinateUrl':url,'hitCoordinateSha256':sha(full_path),
      'frozenCaSha256':sha(work/'hit_raw.pdb'),'fullAtomVsFrozenCaRmsdAngstrom':ca_rmsd,
      'rotationColumnVector':rotation.tolist(),'translation':translation.tolist(),'restoredScores':{k:float(row[k]) for k in ('qtmscore','ttmscore','alntmscore')},
      'pairCount':len(pairs),'allPairsRmsdAngstrom':float(np.sqrt(np.mean(distances**2))),
      'pairsWithin4Angstrom':int(sum(distances<4)),'commands':calls}
    (assets/'ribbon_manifest.json').write_text(json.dumps(manifest,indent=2))
    return {'query':base64.b64encode(q.encode()).decode(),'hit':base64.b64encode(t.encode()).decode(),
      'queryMatched':sorted({a for a,b in pairs}),'hitMatched':sorted({b for a,b in pairs}),
      'hitLabel':hit.get('accession',hit['target']),'queryLength':len(qca),'hitLength':len(full_ca),'queryDomain':positions}
