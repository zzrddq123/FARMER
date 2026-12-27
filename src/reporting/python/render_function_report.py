#!/usr/bin/env python3
"""Render the four-module summary and detailed evidence for a frozen interpretation.

No protein-specific decisions or functional annotations are added here. Evidence
selection is driven by cited IDs and GO-linked frozen donors, recorded for audit.
"""
from pathlib import Path
import argparse, base64, hashlib, html, io, json, re
from report_panels import render_panels, with_alignment
from report_regions import REGION_CSS
from report_geometry import ca_records, pca, prepare_overlay, sha


def esc(value):return html.escape(str(value or ''),quote=True)
def load(path):return json.loads(Path(path).read_text())
def write(path,value):Path(path).write_text(json.dumps(value,indent=2,ensure_ascii=False))
def safe_json(value):return json.dumps(value).replace('<','\\u003c').replace('>','\\u003e').replace('&','\\u0026')
def uri(path):return 'data:image/png;base64,'+base64.b64encode(Path(path).read_bytes()).decode()
def aspects(value):return {'molecular_function':'MF','biological_process':'BP','cellular_component':'CC'}.get(value,value)

def select_evidence(bundle,claims,summary):
    active=[c for c in claims['claims'] if c['role'] in ('primary','supporting_clue','context')]
    primary={g for c in active if c['role']=='primary' for g in c['goIds']}
    active_go={g for c in active for g in c['goIds']}
    cited={e for c in active for e in c['evidenceIds']}
    summary_str=set(summary['structure']['evidenceIds'])
    annotations={a['accession']:a for a in bundle.get('uniprot_annotations',[])}
    def structure_key(hit):
        ann=annotations.get(hit.get('accession'),{})
        gos={g['id'] for g in ann.get('go_terms',[])}
        return (hit['evidence_id'] in summary_str,
                hit['evidence_id'] in cited and bool(gos&primary),
                bool(gos&primary),hit['evidence_id'] in cited,bool(gos&active_go),
                float(hit.get('alignment_tm_score') or 0))
    candidates=[h for h in bundle.get('structure_hits',[]) if
        h['evidence_id'] in cited|summary_str or
        {g['id'] for g in annotations.get(h.get('accession'),{}).get('go_terms',[])}&active_go]
    ordered=sorted(candidates,key=structure_key,reverse=True)
    structure=ordered[0] if ordered else None
    seq_ids=set(summary['sequence']['evidenceIds'])
    seq=sorted(bundle.get('sequence_hits',[]),key=lambda h:(h['evidence_id'] in seq_ids,h['evidence_id'] in cited,float(h.get('bitscore',0))),reverse=True)[:2]
    bio=[];bio_ids=set(summary['biolm']['evidenceIds'])
    for donor in bundle.get('biolm_donor_contexts',[]):
        links=[g for g in donor.get('goEvidence',[]) if g['evidenceId'] in bio_ids|cited and g.get('goId') in active_go]
        if links:
            links.sort(key=lambda g:(g['evidenceId'] in bio_ids,g['goId'] in primary),reverse=True)
            bio.append((donor,links[0]))
    bio.sort(key=lambda item:(item[1]['evidenceId'] in bio_ids,item[1]['goId'] in primary,float(item[0].get('maxCosine') or 0)),reverse=True)
    # Show exactly the reviewed summary's representative donors when available.
    # Additional contextual hits are not decorative evidence for the lead claim.
    reviewed_bio=[item for item in bio if item[1]['evidenceId'] in bio_ids]
    bio=(reviewed_bio or bio)[:2]
    return {'structure':structure,'sequence':seq,'biolm':bio,
      'audit':{'selectionRule':'Summary-cited evidence, then positive claim citations / GO-linked donors; structural quality breaks ties. No alternative-only donor is promoted.',
        'structureEvidenceId':structure['evidence_id'] if structure else None,
        'structureCandidateEvidenceIds':[h['evidence_id'] for h in ordered],
        'sequenceEvidenceIds':[h['evidence_id'] for h in seq],
        'biolmEvidenceIds':[g['evidenceId'] for d,g in bio]}}

def column(title,subtitle,body,contribution,query=False):
    return f'<article class="rd-column {"rd-query-column" if query else "rd-evidence-column"}"><header><h3>{esc(title)}</h3><div class="rd-subtitle">{esc(subtitle)}</div></header><div class="rd-column-main">{body}</div><footer class="rd-foot"><small>Contribution to the prediction</small><p>{esc(contribution)}</p></footer></article>'

def sequence_cards(selection,bundle):
    body='';annotations={a['accession']:a for a in bundle.get('uniprot_annotations',[])}
    length=bundle['protein'].get('sequence_length') or 1
    for hit in selection['sequence']:
        annotation=annotations.get(hit['accession'],{});function=annotation.get('function',[])
        state=' '.join(function)[:210] if function else ('Uncharacterized family homolog' if hit.get('low_information_description') else 'Retained sequence match; annotation details below')
        start=(hit['query_start']-1)/length*250;span=(hit['query_end']-hit['query_start']+1)/length*250
        bar=f'<svg viewBox="0 0 250 10" aria-label="Aligned query span"><rect y="3" width="250" height="4" rx="2" fill="#e5e9ed"/><rect x="{start:.3f}" y="3" width="{span:.3f}" height="4" fill="#c6976f"/></svg>'
        body+=f'<div class="rd-source"><div class="rd-source-head"><a class="rd-accession" href="https://www.uniprot.org/uniprotkb/{esc(hit["accession"])}/entry">{esc(hit["accession"])}</a><span class="rd-organism">{esc(hit.get("organism"))}</span></div><div class="rd-name">{esc(hit.get("description"))}</div><div class="rd-track">{bar}<small>Aligned query span</small></div><div class="rd-metrics"><span><strong>{hit["percent_identity"]:.1f}%</strong> identity</span><span><strong>{hit["query_coverage"]*100:.0f}%</strong> coverage</span></div><div class="rd-annotation-state">{esc(state)}</div></div>'
    if not body:
        state='0 retained sequence hits' if bundle.get('negative_search_evidence') else 'No retained sequence hit records'
        body=f'<div class="rd-empty-state"><strong>{state}</strong><p>Frozen sequence evidence</p></div>'
    return body

def bio_cards(selection,terms,bundle):
    body=''
    names={a['accession']:a.get('protein_name') for a in bundle.get('uniprot_annotations',[])}
    for donor,link in selection['biolm']:
        accession=donor['canonicalAccession'];models=' / '.join({'protrek':'ProTrek','esm2':'ESM-2','esmc':'ESMC'}.get(m,m) for m in donor.get('bioLMModels',[]))
        name=donor.get('proteinName')
        if not name or name.lower()=='unknown':name=names.get(accession) or 'Name unavailable'
        cosine=donor.get('maxCosine');score=f'{cosine:.3f}' if cosine is not None else '—';width=max(0,min(100,(cosine or 0)*100))
        body+=f'<div class="rd-source"><div class="rd-source-head"><a class="rd-accession" href="https://www.uniprot.org/uniprotkb/{esc(accession)}/entry">{esc(accession)}</a><span class="rd-model">{esc(models)}</span></div><div class="rd-name">{esc(name)}</div><div class="rd-cosine"><span>Cosine</span><div class="rd-cosine-track"><i style="width:{width:.3f}%"></i></div><strong>{score}</strong></div><div class="rd-go-link"><span class="rd-go-aspect">{esc(aspects(link.get("aspect")))}</span><div><div class="rd-go-name">{esc(terms.get(link["goId"],{}).get("termName",link["goId"]))}</div><div class="rd-go-meta">{esc(link["goId"])} · {esc(link.get("evidenceCode"))} annotation</div></div></div></div>'
    return body or '<div class="rd-empty-state"><strong>No retained GO-linked donor for the displayed interpretation</strong></div>'


def structure_body(hit,bundle,assets,data,problems):
    if not hit:return '<div class="rd-empty-state"><strong>No retained structural support for this interpretation</strong></div>'
    ann=next((a for a in bundle.get('uniprot_annotations',[]) if a['accession']==hit.get('accession')),{})
    name=ann.get('protein_name') or hit.get('accession') or hit['target']
    body=f'<div class="rd-hit-title"><strong>{esc(name)}</strong></div><div class="rd-hit-function">{esc(hit.get("accession"))} · {"Local domain match" if hit.get("query_domain_range") else "Full-query search match"}</div>'
    def score(key):
        value = hit.get(key)
        return f'{value:.3f}' if isinstance(value, (int, float)) else '—'
    metrics = (f'<div class="rd-name">Frozen structural alignment</div><div class="rd-metrics">'
               f'<span>Alignment TM <strong>{score("alignment_tm_score")}</strong></span>'
               f'<span>Query TM <strong>{score("query_tm_score")}</strong></span></div>')
    if not data:
        return body + (f'<div class="rd-source">{metrics}<div class="rd-annotation-state">'
                       'No verified coordinates are available for this alignment.</div></div>')
    preview = assets / 'ribbon_preview.png'
    if preview.is_file():
        fallback = (f'<img class="rd-preview" src="{uri(preview)}" alt="Blue query and red donor ribbons; '
                    'unmatched context translucent" width="1000" height="700">')
        status = 'Structure preview'
    else:
        fallback = (f'<div class="rd-source" data-rd-placeholder>{metrics}<div class="rd-annotation-state">'
                    'Static preview unavailable. Open this report with JavaScript and WebGL enabled '
                    'to view the embedded structures.</div></div>')
        status = 'Verified coordinates embedded'
    return body + f'''<div class="rd-viewer" data-ready="false" aria-label="Ribbon superposition of query and hit">
        {fallback}<div class="rd-live"></div></div>
      <div class="rd-structure-action"><span class="rd-viewer-status" data-rd-status aria-live="polite">{status}</span>
        <button class="rd-start" type="button" data-rd-start hidden>Explore 3D</button></div>
      <div class="rd-tools" hidden><select data-rd-mode aria-label="Structure display">
        <option value="overlay">Overlay</option><option value="query">Query only</option>
        <option value="hit">Donor only</option></select>
        <label><input type="checkbox" data-rd-context checked>Unmatched context</label>
        <button type="button" data-rd-scope>Full context</button></div>'''


def viewer_source(project):
    assets=project/'assets'
    return ("/*!\n"+(assets/'3Dmol.LICENSE.txt').read_text()+"\n*/\n"
            +(assets/'3Dmol-min.js.LICENSE.txt').read_text()+"\n"+(assets/'3Dmol.min.js').read_text())


def save_preview(png, path, crop=False):
    """Only publish a screenshot after checking that the viewer rendered content."""
    from PIL import Image, ImageChops
    picture = Image.open(io.BytesIO(png)).convert('RGB')
    diff = ImageChops.difference(picture, Image.new('RGB', picture.size, 'white'))
    box = diff.convert('L').point(lambda x: 255 if x > 20 else 0).getbbox()
    if not box or all(low == high for low, high in picture.getextrema()):
        raise ValueError('Empty structure render')
    if crop:
        picture = picture.crop(box)
        frame = Image.new('RGB', (picture.width + 40, picture.height + 40), 'white')
        frame.paste(picture, (20, 20))
        buffer = io.BytesIO()
        frame.save(buffer, format='PNG')
        png = buffer.getvalue()
    path.write_bytes(png)


def render_previews(project,assets,query_path,data,problems,confidence):
    # A failed rebuild must not inherit previous images or their provenance.
    for name in ('ribbon_preview.png', 'query_preview.png', 'query_preview_manifest.json',
                 'query_overview.pdb', 'query_preview_render.html', 'ribbon_preview_render.html'):
        (assets / name).unlink(missing_ok=True)
    if not query_path and not data:return
    # Optional local renderer. Missing browser support never discards a report.
    try:
        from playwright.sync_api import sync_playwright,expect
        library=viewer_source(project)
        with sync_playwright() as p:
            browser=p.chromium.launch(headless=True,args=['--enable-webgl','--use-gl=angle','--use-angle=swiftshader','--enable-unsafe-swiftshader'])
            page=browser.new_page(viewport={'width':1000,'height':700},device_scale_factor=2,offline=True)
            def snapshot(script,name):
                doc='<!doctype html><html><meta charset="utf-8"><style>body{margin:0;background:white}#stage{position:relative;width:1000px;height:700px}</style><div id="stage"></div><script>'+library+'</script><script>const v=$3Dmol.createViewer(document.getElementById("stage"),{backgroundColor:"white",antialias:true,disableFog:true});'+script+';v.render();document.getElementById("stage").dataset.ready="true";</script></html>'
                path=assets/(name+'_render.html');path.write_text(doc);page.goto(path.as_uri());expect(page.locator('#stage')).to_have_attribute('data-ready','true')
                save_preview(page.locator('#stage').screenshot(), assets / (name + '.png'), crop=name == 'query_preview')
            if query_path:
                query=pca(Path(query_path).read_text());(assets/'query_overview.pdb').write_text(query)
                encoded=json.dumps(base64.b64encode(query.encode()).decode())
                scores = safe_json(confidence.get('scores') if confidence else None)
                coloring = '''colorfunc:a=>{
                  const key=[(a.chain||"").trim(),a.resi,(a.icode||"").trim()].join(":");
                  const v=scores?scores[key]:a.b;
                  return !Number.isFinite(v)||v<0||v>100?"#536f82":v>90?"#0053D6":v>70?"#65CBF3":v>50?"#FFDB13":"#FF7D45"
                }''' if confidence else 'color:"#536f82"'
                snapshot('const scores='+scores+';v.addModel(atob('+encoded+'),"pdb");v.setStyle({},{cartoon:{'+coloring+',style:"rectangle",arrows:true,thickness:.35}});v.zoomTo();v.zoom(1.08)','query_preview')
                write(assets/'query_preview_manifest.json',{'source':str(query_path),'sourceSha256':sha(query_path),'colorScoreSource':confidence['source'] if confidence else None,'alphaFoldStylePaletteUsed':bool(confidence),'residues':len(ca_records(query))})
            if data:
                script='const d='+safe_json(data)+';const qm=v.addModel(atob(d.query),"pdb"),hm=v.addModel(atob(d.hit),"pdb"),qc=v.addModel(atob(d.query),"pdb"),hc=v.addModel(atob(d.hit),"pdb");const qs={resi:d.queryMatched},hs={resi:d.hitMatched};const style=(color,opacity)=>({cartoon:{color,opacity,style:"rectangle",arrows:true,thickness:.35}});qm.setStyle(qs,style("#006AD4",1));hm.setStyle(hs,style("#E54236",1));qc.setStyle({not:qs},style("#8899AA",.32));hc.setStyle({not:hs},style("#8899AA",.32));v.zoomTo({or:[{model:0,resi:d.queryMatched},{model:1,resi:d.hitMatched}]});v.zoom(1.30)'
                snapshot(script,'ribbon_preview')
            browser.close()
    except Exception as exc:problems.append({'stage':'preview_render','reason':str(exc)[:400]})


def main():
    parser=argparse.ArgumentParser();parser.add_argument('--output',type=Path,required=True);parser.add_argument('--project-root',type=Path,required=True);parser.add_argument('--display-name');args=parser.parse_args()
    out=args.output.resolve();project=args.project_root.resolve();assets=out/'structure_assets';assets.mkdir(exist_ok=True)
    bundle=load(out/'locked_jev/evidence_bundle.json');claims=load(out/'functional_claims.json');summary=load(out/'evidence_summary.json');landscape=load(out/'ontology_landscape.json');inputs=load(out/'report_render_inputs.json')
    terms={t['goId']:t for a in landscape['aspects'] for t in a['terms']};case=bundle['protein'].get('protein_id') or inputs['targetId'];name=args.display_name or case;selection=select_evidence(bundle,claims,summary)
    problems=[];data=None;query=inputs.get('queryStructurePath');sequence=inputs.get('sequence') or '';hit=selection['structure']
    # Remove stale geometry on every rebuild.
    for file in ('ribbon_manifest.json','query_full_atoms.pdb','hit_full_atoms.pdb'):(assets/file).unlink(missing_ok=True)
    if query:
        expected=bundle['protein'].get('structure_input_sha256')
        normalized_hash=hashlib.sha256((Path(query).read_text(encoding='utf-8',errors='replace').rstrip()+'\n').encode()).hexdigest()
        bound=inputs.get('inputBinding') or {}
        binding_valid=False
        if bound.get('manifestPath') and Path(bound['manifestPath']).is_file():
            binding_manifest=load(bound['manifestPath'])
            binding_valid=(sha(bound['manifestPath'])==bound.get('manifestSha256')
                and binding_manifest.get('bundle_sha256')==sha(out/'locked_jev/evidence_bundle.json')
                and binding_manifest.get('target',{}).get('structure_sha256')==sha(query))
        if expected and normalized_hash!=expected and not binding_valid:
            problems.append({'stage':'query_input','reason':'Query coordinates do not match a bound frozen structure hash'})
            query=None
    elif bundle['protein'].get('structure_available'):
        problems.append({'stage':'query_input','reason':'Frozen query structure is not available in this input binding'})
    sequence_hash=bundle['protein'].get('sequence_sha256')
    if sequence and sequence_hash and hashlib.sha256(sequence.encode()).hexdigest()!=sequence_hash:
        raise ValueError('Query sequence does not match the frozen evidence sequence hash')
    if query and hit:
        try:data=prepare_overlay(with_alignment(hit,out/"locked_jev",inputs),bundle,query,assets)
        except Exception as exc:problems.append({'stage':'frozen_overlay','reason':str(exc)[:400]})
    confidence = inputs.get('queryConfidence') if query else None
    if query and 'queryConfidence' not in inputs and inputs.get('usePlddt') is True and bundle['protein'].get('structure_confidence_source') == 'alphafold_plddt':
        confidence = {'source': 'alphafold_plddt'}
    render_previews(project,assets,query,data,problems,confidence)
    chips='';primary=list(dict.fromkeys(g for c in claims['claims'] if c['role']=='primary' for g in c['goIds']))
    for go in primary[:2]:
        t=terms[go];rank=t.get('globalRank') if t.get('globalRank') is not None else t['localRank']
        chips+=f'<span><b>{aspects(t["aspect"])} #{rank}</b>{esc(t["termName"])}</span>'
    qimage=f'<img class="rd-query-preview" src="{uri(assets/"query_preview.png")}" alt="Whole query structure">' if (assets/'query_preview.png').exists() else '<div class="rd-empty-state">Query structure preview unavailable</div>'
    sequence_html=esc(sequence) if sequence else 'Sequence input unavailable'
    query_column=f'<article class="rd-column rd-query-column"><header><h3>Query protein</h3><div class="rd-subtitle">{esc(name)}</div></header><div class="rd-column-main">{qimage}<div class="rd-query-meta"><span>Sequence</span><strong>{len(sequence):,} aa</strong></div><div class="rd-query-sequence-scroll" role="region" aria-label="Complete query amino acid sequence" tabindex="0">{sequence_html}</div></div><div class="rd-query-conclusion"><div class="rd-conclusion-label">Functional prediction</div><h3>{esc(claims["displayTitle"])}</h3><div class="rd-ranks">{chips}</div></div></article>'
    sequence_col=column('Sequence evidence','BLASTP · Swiss-Prot',sequence_cards(selection,bundle),summary['sequence']['contribution'])
    structure_col=column('Structure evidence','Foldseek · frozen alignment',structure_body(hit,bundle,assets,data,problems),summary['structure']['contribution'])
    bio_col=column('PLM evidence','Retrieved donors → GO annotations',bio_cards(selection,terms,bundle),summary['biolm']['contribution'])
    notes='Embedding cosine is retrieval similarity. Donor annotations and query functional assignments are distinct; correlated donors across modules are not independent confirmations. Structure cartoons use only verified coordinates and frozen alignments. '
    if query:
        notes += 'Query colours indicate per-residue pLDDT.' if confidence else 'The query preview uses a uniform colour.'
    section=f'<section class="rd-report" id="evidence-to-conclusion"><div class="rd-heading"><h2>Function and evidence</h2><span>{esc(name)}</span></div><div class="rd-grid rd-four-grid">{query_column}{sequence_col}{structure_col}{bio_col}</div><details class="rd-evidence-notes"><summary>Evidence details</summary><p>{esc(notes)}</p><p>{esc("; ".join(p["reason"] for p in problems))}</p></details>'+(f'<script type="application/json" data-rd-structure>{safe_json(data)}</script>' if data else '')+'</section>'
    css=(project/'assets/function-report/report.css').read_text();script=(project/'assets/function-report/ribbon_viewer.js').read_text();library=viewer_source(project)
    standalone='<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>'+esc(name)+' · Function and evidence</title><style>body{margin:0;padding:24px;max-width:1440px;background:#fff}'+css+'</style></head><body>'+section+'<script>'+library+'</script><script>'+script+'</script></body></html>'
    original=(out/'function_prediction_report.html').read_text()
    pattern=r'<section class="(?:evidence-reasoning-compact|rd-report)" id="evidence-to-conclusion">.*?</section>'
    report,n=re.subn(pattern,lambda _:section,original,count=1,flags=re.S)
    if n!=1:raise ValueError('Report evidence section not found exactly once')
    report,details=render_panels(report,project,out,bundle,inputs,query,selection,data,problems)
    css+=REGION_CSS
    script+='\n'+(project/'assets/function-report/hit_viewer.js').read_text()
    visualization=out/'structure_visualization_manifest.json'
    if visualization.is_file():
        record=load(visualization)
        record.update(structureReferences=details,referenceHit=hit,referenceSuperposed=bool(data),
                      referenceStructurePath=str(assets/'hit_full_atoms.pdb') if data else None)
        write(visualization,record)
    # Idempotent presentation-only replacement; original GO tables remain untouched.
    report=re.sub(r'<style data-four-module-style>.*?</style>','',report,flags=re.S)
    report=re.sub(r'<script data-four-module-viewer>.*?</script>','',report,flags=re.S)
    report=report.replace('</head>','<style data-four-module-style>'+css+'</style></head>',1).replace('</body>','<script data-four-module-viewer>'+script+'</script></body>',1)
    report=re.sub(r'data-report-template="jev-function-report\.v[45]-[a-z-]+"',
                  'data-report-template="jev-function-report.v7-detailed-evidence"',report,count=1)
    (out/'function_prediction_report.html').write_text(report);(out/'function_evidence.html').write_text(standalone)
    manifest={'schemaVersion':'jev-four-module-report.v1','case':case,'title':claims['displayTitle'],'moduleOrder':['query_protein_and_prediction','sequence_evidence','structure_evidence','biolm_evidence'],
      'structurePanels':details,'detailOverlays':sum(r['coordinatesEmbedded'] for r in details),
      'selection':selection['audit'],'querySequenceLength':len(sequence),'querySequenceSha256':hashlib.sha256(sequence.encode()).hexdigest(),
      'sourceHashes':{str(path.relative_to(out)):sha(path) for path in [out/'functional_claims.json',out/'function_prediction_report.json',out/'evidence_summary.json',out/'locked_jev/go_level_ranked_predictions.json',out/'locked_jev/evidence_bundle.json']},
      'overlayAvailable':bool(data),'overlayPreviewAvailable':bool(data and (assets/'ribbon_preview.png').is_file()),
      'queryPreviewAvailable':(assets/'query_preview.png').is_file(),'presentationLimitations':problems,'noNewFunctionalEvidence':True,'ranksAndScoresUnchanged':True,
      'artifacts':{p.name:sha(p) for p in [out/'function_evidence.html',out/'function_prediction_report.html']}}
    write(out/'report_display.json',manifest);print(json.dumps({'report':str(out/'function_prediction_report.html'),'overlayAvailable':manifest['overlayAvailable'],'limitations':problems}))

if __name__=='__main__':main()
