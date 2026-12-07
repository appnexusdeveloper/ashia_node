'use strict';
/** Minimal text-only PDF writer (Helvetica, A4, one page per ~50 lines) - enough for booking / invoice summaries without a PDF dependency. */
const esc = (s) => String(s).replace(/[^\x20-\x7E]/g, (c) => ({ é: 'e', è: 'e', ê: 'e', à: 'a', â: 'a', ô: 'o', î: 'i', ç: 'c', ü: 'u', '→': '->', '•': '*' }[c] || '?')).replace(/([\\()])/g, '\\$1');

/** lines: [{ text, size?, bold? }] or plain strings. Returns a Buffer. */
function render(title, lines) {
  const rows = [{ text: title, size: 18, bold: true }, { text: '' }, ...lines.map((l) => (typeof l === 'string' ? { text: l } : l))];
  const pages = []; for (let i = 0; i < rows.length; i += 48) pages.push(rows.slice(i, i + 48));
  const objs = []; const add = (s) => { objs.push(s); return objs.length; };
  add('<< /Type /Catalog /Pages 2 0 R >>');
  add(`<< /Type /Pages /Kids [${pages.map((_, i) => `${5 + i * 2} 0 R`).join(' ')}] /Count ${pages.length} >>`);
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>');
  pages.forEach((p, i) => {
    let y = 800; let c = '';
    for (const r of p) { const size = r.size || 11; c += `BT /${r.bold ? 'F2' : 'F1'} ${size} Tf 50 ${y} Td (${esc(r.text)}) Tj ET\n`; y -= size + 6; }
    add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${6 + i * 2} 0 R >>`);
    add(`<< /Length ${Buffer.byteLength(c)} >>\nstream\n${c}endstream`);
  });
  let out = '%PDF-1.4\n'; const offs = [];
  objs.forEach((o, i) => { offs.push(Buffer.byteLength(out)); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(out, 'latin1');
}
module.exports = { render };
