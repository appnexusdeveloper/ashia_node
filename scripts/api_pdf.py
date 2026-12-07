import json,sys
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import getSampleStyleSheet,ParagraphStyle
from reportlab.platypus import SimpleDocTemplate,Paragraph,Preformatted,Spacer,PageBreak
from xml.sax.saxutils import escape
R=json.load(open('storage/tmp_docs/api.json'))
ss=getSampleStyleSheet(); code=ParagraphStyle('c',fontName='Courier',fontSize=6.5,leading=8,backColor='#f3f6fb')
S=[Paragraph('ASHIA Logistics - Customer App API Reference',ss['Title']),
Paragraph('Base URL: /api/v1 &nbsp; Auth: Authorization: Bearer &lt;token&gt;. Responses use {success, message, data}. Samples were captured from the running API on a fresh test database (a path id of 1 that does not exist returns 404; empty-body writes return 422 showing field errors). Total endpoints: %d.'%len(R),ss['Normal']),Spacer(1,10)]
cur=None
for r in R:
    g=r['path'].replace('/api/v1/','').split('/')[0]
    if g!=cur: cur=g; S.append(Paragraph(g.upper(),ss['Heading2']))
    S.append(Paragraph('<b>%s</b> %s &nbsp; <font color="#1765C0">[HTTP %s]</font>'%(r['method'],escape(r['path'].replace('/api/v1','')),r['status']),ss['Normal']))
    b=json.dumps(r['body'],indent=1,ensure_ascii=False) if r['body'] is not None else '(not called - destructive)'
    b=b if len(b)<900 else b[:900]+'\n ... (truncated)'
    S.append(Preformatted(b,code)); S.append(Spacer(1,5))
SimpleDocTemplate('ASHIA_Customer_App_API.pdf',pagesize=A4,leftMargin=30,rightMargin=30,topMargin=30,bottomMargin=30).build(S)
