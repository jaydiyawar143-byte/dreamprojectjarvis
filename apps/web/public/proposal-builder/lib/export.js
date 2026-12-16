/* Builds a .docx Blob from the proposal model. Needs global `docx`. */
(function (root) {
  function hex(c) { return String(c || '#000000').replace('#', '').toUpperCase(); }

  async function buildDocx(m, logo) {
    const D = root.docx;
    const { Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell, WidthType,
      ImageRun, AlignmentType, BorderStyle, ShadingType, Footer, PageNumber, TableLayoutType, ExternalHyperlink } = D;
    const b64 = s => { const bin = atob(String(s).split(',')[1] || ''); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; };
    const link = (text, url, o = {}) => new ExternalHyperlink({ link: url, children: [new TextRun({ text, font: FONT, size: o.size || 22, bold: o.bold !== false, color: hex(o.color || t.accent), underline: {} })] });
    const t = m.theme;
    const FONT = 'Calibri';
    const run = (text, o = {}) => new TextRun({ text: String(text ?? ''), font: FONT, size: o.size || 22, bold: o.bold, italics: o.italics, color: o.color ? hex(o.color) : '1F2933' });
    const para = (text, o = {}) => new Paragraph({ children: [run(text, o)], spacing: { after: o.after ?? 120, before: o.before ?? 0 }, alignment: o.align });
    const heading = (text) => new Paragraph({
      children: [run(text, { bold: true, size: 30, color: t.h })],
      spacing: { before: 320, after: 120 },
      border: { bottom: { style: BorderStyle.SINGLE, size: 8, color: hex(t.accent), space: 4 } },
      keepNext: true
    });
    const bullet = (text) => new Paragraph({ children: [run(text)], bullet: { level: 0 }, spacing: { after: 60 } });
    const none = { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' };
    const line = { style: BorderStyle.SINGLE, size: 4, color: 'D9E2EC' };
    const cell = (text, o = {}) => new TableCell({
      children: [new Paragraph({ children: [run(text, { bold: o.bold, color: o.color, size: o.size || 20 })], alignment: o.right ? AlignmentType.RIGHT : AlignmentType.LEFT })],
      shading: o.fill ? { type: ShadingType.CLEAR, color: 'auto', fill: hex(o.fill) } : undefined,
      margins: { top: 80, bottom: 80, left: 110, right: 110 },
      width: o.w ? { size: o.w, type: WidthType.PERCENTAGE } : undefined,
      borders: { top: line, bottom: line, left: none, right: none }
    });
    const table = (head, rows, totals = [], widths) => new Table({
      width: { size: 100, type: WidthType.PERCENTAGE },
      layout: TableLayoutType.FIXED,
      rows: [
        new TableRow({ tableHeader: true, children: head.map((h, i) => cell(h, { bold: true, color: '#FFFFFF', fill: t.h, right: i > 0 && i === head.length - 1, w: widths && widths[i] })) }),
        ...rows.map(r => new TableRow({ cantSplit: true, children: r.map((c, i) => cell(c, { right: i > 0 && i === r.length - 1, w: widths && widths[i] })) })),
        ...totals.map(r => new TableRow({ cantSplit: true, children: r.map((c, i) => cell(c, { bold: true, fill: t.soft, right: i > 0 && i === r.length - 1, w: widths && widths[i] })) }))
      ]
    });

    const kids = [];
    if (logo && logo.data) {
      kids.push(new Paragraph({ children: [new ImageRun({ type: 'png', data: logo.data, transformation: { width: logo.w, height: logo.h } })], spacing: { after: 200 } }));
    }
    if (m.clientLogo && m.clientLogo.data) {
      const cw = Math.min(150, m.clientLogo.w), ch = Math.round(m.clientLogo.h * cw / m.clientLogo.w);
      kids.push(new Paragraph({ alignment: AlignmentType.RIGHT, children: [new ImageRun({ type: 'png', data: b64(m.clientLogo.data), transformation: { width: cw, height: ch } })], spacing: { after: 120 } }));
    }
    kids.push(new Paragraph({ children: [run(m.title.toUpperCase(), { bold: true, size: 40, color: t.h })], spacing: { after: 80 } }));
    if (m.subtitle) kids.push(para(m.subtitle, { size: 24, color: t.accent, bold: true, after: 80 }));
    kids.push(para(m.preparedLine, { size: 20, color: '#5A6B80', after: 60 }));
    kids.push(para(m.metaLine, { size: 20, color: '#5A6B80', after: 240 }));

    for (const b of m.blocks) {
      if (b.h) kids.push(heading(b.h));
      if (b.type === 'p') b.items.forEach(x => kids.push(para(x)));
      if (b.type === 'ul') b.items.forEach(x => kids.push(bullet(x)));
      if (b.type === 'kv') kids.push(new Table({
        width: { size: 100, type: WidthType.PERCENTAGE }, layout: TableLayoutType.FIXED,
        rows: b.items.map(r => new TableRow({ cantSplit: true, children: [cell(r[0], { bold: true, w: 30 }), cell(r[1], { w: 70 })] }))
      }));
      if (b.type === 'table') { kids.push(table(b.head, b.rows, b.totals || [], b.widths)); if (b.note) kids.push(para(b.note, { size: 18, color: '#5A6B80', before: 80 })); kids.push(para('', { after: 80 })); }
      if (b.type === 'steps') b.items.forEach(s => {
        kids.push(new Paragraph({ children: [run(s.t, { bold: true, color: t.h })], spacing: { before: 120, after: 40 }, keepNext: true }));
        if (s.d) kids.push(para(s.d, { after: 60 }));
      });
      if (b.type === 'svc') b.items.forEach(s => {
        kids.push(new Paragraph({ children: [run(s.name, { bold: true, size: 24, color: t.ink }), run('   ' + s.priceLabel, { bold: true, size: 22, color: t.accent })], spacing: { before: 200, after: 60 }, keepNext: true }));
        s.del.forEach(x => kids.push(bullet(x)));
        if (s.meta) kids.push(para(s.meta, { size: 18, color: '#5A6B80', italics: true, after: 80 }));
      });
      if (b.type === 'accept') {
        kids.push(para(b.text, { after: 80 }));
        kids.push(new Paragraph({ children: [link(b.linkText, b.url, { size: 26 })], spacing: { after: 160 } }));
        kids.push(new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, layout: TableLayoutType.FIXED, rows: [new TableRow({ children: ['Client signature & date', 'For ' + (m.company || 'Service provider')].map(x => new TableCell({ width: { size: 50, type: WidthType.PERCENTAGE }, margins: { top: 700, bottom: 80, left: 110, right: 110 }, borders: { top: none, left: none, right: none, bottom: line }, children: [new Paragraph({ children: [run(x, { size: 18, color: '#5A6B80' })] })] })) })] }));
      }
      if (b.type === 'pay') {
        const rows = b.items.map(r => new TableRow({ cantSplit: true, children: [cell(r[0], { bold: true, w: 30 }), cell(r[1], { w: 70 })] }));
        kids.push(new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, layout: TableLayoutType.FIXED, rows }));
        if (b.qr) {
          kids.push(new Paragraph({ children: [new ImageRun({ type: 'gif', data: b64(b.qr), transformation: { width: 130, height: 130 } })], spacing: { before: 160, after: 40 } }));
          kids.push(para(b.qrCaption || '', { size: 18, color: '#5A6B80' }));
        }
      }
      if (b.type === 'social') b.items.forEach(x => {
        const ch = [];
        if (x.png) ch.push(new ImageRun({ type: 'png', data: b64(x.png), transformation: { width: 16, height: 16 } }));
        ch.push(new TextRun({ text: '  ', font: FONT }));
        ch.push(link(x.label, x.url, { bold: false, size: 21 }));
        ch.push(new TextRun({ text: '   ' + x.url.replace(/^https:\/\//, ''), font: FONT, size: 18, color: '8A98A8' }));
        kids.push(new Paragraph({ children: ch, spacing: { after: 60 } }));
      });
      if (b.type === 'big') kids.push(table(b.items.map(i => i.label), [b.items.map(i => i.value)], [], b.items.map(() => Math.floor(100 / b.items.length))));
    }

    kids.push(para('', { after: 200 }));
    kids.push(para(m.footer, { size: 18, color: '#5A6B80', align: AlignmentType.CENTER }));

    const doc = new Document({
      creator: m.company || 'Proposal',
      title: m.title,
      styles: { default: { document: { run: { font: FONT, size: 22 } } } },
      sections: [{
        properties: { page: { margin: { top: 1000, bottom: 1000, left: 1100, right: 1100 } } },
        footers: {
          default: new Footer({ children: [new Paragraph({ alignment: AlignmentType.CENTER, children: [run(m.footerShort + '  ·  Page ', { size: 16, color: '#8A98A8' }), new TextRun({ children: [PageNumber.CURRENT], font: FONT, size: 16, color: '8A98A8' })] })] })
        },
        children: kids
      }]
    });
    return Packer.toBlob ? Packer.toBlob(doc) : Packer.toBuffer(doc);
  }
  root.buildDocx = buildDocx;
})(typeof window !== 'undefined' ? window : globalThis);
