"""In-memory PDF and DOCX builders shared by tests and benchmarks.

``make_pdf`` writes a minimal valid PDF (Helvetica text lines plus URI link
annotations, which pypdf reads back exactly as real producers write them).
``make_docx`` assembles a Word archive with optional hyperlink relationships
and footnotes. Neither needs Word, ReportLab or any network access.
"""
import io
import zipfile
from xml.sax.saxutils import escape


def make_pdf(pages, links=None):
    """Write a small valid PDF.

    ``pages``: list of pages, each a list of text lines.
    ``links``: {page index: [uri, ...]} link annotations (invisible rectangles).
    """
    links = links or {}
    objects = []  # object bodies, 1-based ids assigned in order

    def add(body):
        objects.append(body)
        return len(objects)

    font = add(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
    pages_id = add(None)  # placeholder, filled once kids are known
    kids = []
    for index, lines in enumerate(pages):
        stream = ["BT /F1 9 Tf 12 TL 40 800 Td"]
        for line in lines:
            safe = line.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
            stream.append(f"({safe}) Tj T*")
        stream.append("ET")
        data = "\n".join(stream).encode("latin-1")
        content = add(b"<< /Length %d >>\nstream\n" % len(data) + data + b"\nendstream")
        annots = [add(("<< /Type /Annot /Subtype /Link /Rect [40 40 200 52] /Border [0 0 0] "
                       f"/A << /S /URI /URI ({uri}) >> >>").encode("latin-1")) for uri in links.get(index, [])]
        annot_ref = (" /Annots [" + " ".join(f"{a} 0 R" for a in annots) + "]") if annots else ""
        kids.append(add((f"<< /Type /Page /Parent {pages_id} 0 R /MediaBox [0 0 595 842] "
                         f"/Resources << /Font << /F1 {font} 0 R >> >> /Contents {content} 0 R{annot_ref} >>").encode()))
    objects[pages_id - 1] = (f"<< /Type /Pages /Kids [{' '.join(f'{k} 0 R' for k in kids)}] /Count {len(kids)} >>").encode()
    catalog = add(f"<< /Type /Catalog /Pages {pages_id} 0 R >>".encode())
    out = io.BytesIO()
    out.write(b"%PDF-1.4\n")  # BytesIO(initial) would start writing at offset 0
    offsets = []
    for number, body in enumerate(objects, 1):
        offsets.append(out.tell())
        out.write(b"%d 0 obj\n" % number + body + b"\nendobj\n")
    xref = out.tell()
    out.write(b"xref\n0 %d\n0000000000 65535 f \n" % (len(objects) + 1))
    for offset in offsets:
        out.write(b"%010d 00000 n \n" % offset)
    out.write(b"trailer\n<< /Size %d /Root %d 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (len(objects) + 1, catalog, xref))
    return out.getvalue()


W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'


def para(text):
    return "<w:p><w:r><w:t xml:space=\"preserve\">" + escape(text) + "</w:t></w:r></w:p>"


def make_docx(body, rels=None, footnotes=None):
    """Assemble a .docx with an optional hyperlink relationship part and footnotes."""
    target = io.BytesIO()
    with zipfile.ZipFile(target, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("word/document.xml", f"<w:document {W}><w:body>{body}</w:body></w:document>")
        if rels:
            items = "".join(f'<Relationship Id="rId{i}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" '
                            f'Target="{escape(url)}" TargetMode="External"/>' for i, url in enumerate(rels, 1))
            archive.writestr("word/_rels/document.xml.rels",
                             f'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">{items}</Relationships>')
        if footnotes:
            archive.writestr("word/footnotes.xml", f"<w:footnotes {W}><w:footnote>{footnotes}</w:footnote></w:footnotes>")
    return target.getvalue()
