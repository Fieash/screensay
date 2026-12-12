"""Build a small multi-page PDF with running furniture, a hyphenated line
break and multi-line paragraphs, so the PDF text pipeline can be tested
against a real document."""
import zlib, sys

def esc(s): return s.replace('\\', r'\\').replace('(', r'\(').replace(')', r'\)')

def text(x, y, size, font, s):
    return f"BT /{font} {size} Tf 1 0 0 1 {x} {y} Tm ({esc(s)}) Tj ET\n"

PAGES = []

# --- page 1 -------------------------------------------------------------
p = text(72, 760, 9, 'F1', 'Annual Report 2026')
p += text(290, 36, 9, 'F1', 'Page 1')
p += text(72, 700, 16, 'F2', 'Undersea Infrastructure')
p += text(72, 660, 11, 'F1', 'The repair fleet is small and ageing. A single break can inter-')
p += text(72, 646, 11, 'F1', 'rupt service for weeks at a time, and the ships are booked')
p += text(72, 632, 11, 'F1', 'months ahead.')
p += text(72, 596, 11, 'F1', 'A second paragraph begins after a wider vertical gap.')
p += text(72, 560, 11, 'F1', 'Capacity grew')
p += text(200, 560, 11, 'F1', 'quickly after 2019.')
PAGES.append(p)

# --- page 2 -------------------------------------------------------------
p = text(72, 760, 9, 'F1', 'Annual Report 2026')
p += text(290, 36, 9, 'F1', 'Page 2')
p += text(72, 700, 11, 'F1', 'Ownership of the newer routes has shifted towards the large')
p += text(72, 686, 11, 'F1', 'cloud providers, which now fund most new builds outright.')
PAGES.append(p)

# --- page 3: unique line in the header band must survive ---------------
p = text(72, 760, 9, 'F1', 'Annual Report 2026')
p += text(290, 36, 9, 'F1', 'Page 3')
p += text(72, 752, 9, 'F1', 'Appendix C: Methodology')
p += text(72, 700, 11, 'F1', 'Figures were taken from public filings and from operator')
p += text(72, 686, 11, 'F1', 'disclosures made during the period under review.')
PAGES.append(p)

objs = {}
n_pages = len(PAGES)
page_ids = [3 + 2 * i for i in range(n_pages)]
content_ids = [4 + 2 * i for i in range(n_pages)]
font_a = 3 + 2 * n_pages
font_b = font_a + 1

objs[1] = '<</Type/Catalog/Pages 2 0 R>>'
objs[2] = f'<</Type/Pages/Kids[{" ".join(f"{i} 0 R" for i in page_ids)}]/Count {n_pages}>>'
for i, (pid, cid) in enumerate(zip(page_ids, content_ids)):
    objs[pid] = (f'<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]'
                 f'/Resources<</Font<</F1 {font_a} 0 R/F2 {font_b} 0 R>>>>'
                 f'/Contents {cid} 0 R>>')
    stream = PAGES[i].encode('latin-1')
    objs[cid] = ('<</Length %d>>\nstream\n' % len(stream)) + stream.decode('latin-1') + '\nendstream'
objs[font_a] = '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>'
objs[font_b] = '<</Type/Font/Subtype/Type1/BaseFont/Helvetica-Bold/Encoding/WinAnsiEncoding>>'

out = '%PDF-1.4\n'
offsets = {}
for num in sorted(objs):
    offsets[num] = len(out)
    out += f'{num} 0 obj\n{objs[num]}\nendobj\n'
xref = len(out)
top = max(objs) + 1
out += f'xref\n0 {top}\n0000000000 65535 f \n'
for num in range(1, top):
    out += '%010d 00000 n \n' % offsets.get(num, 0)
out += f'trailer\n<</Size {top}/Root 1 0 R>>\nstartxref\n{xref}\n%%EOF\n'

open(sys.argv[1], 'wb').write(out.encode('latin-1'))
print('wrote', sys.argv[1], len(out), 'bytes')
