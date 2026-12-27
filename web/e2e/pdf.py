"""Reads the PDFs that page.pdf() makes, with what macOS brings along (Quartz
through PyObjC). Where that is missing a test that needs it is skipped."""
import firefox

try:
    import Quartz
    from Foundation import NSData
except ImportError:
    Quartz = None


def _open(data):
    if Quartz is None:
        raise firefox.Unsupported('reading a PDF needs PyObjC (Quartz)')
    return Quartz.PDFDocument.alloc().initWithData_(NSData.dataWithBytes_length_(data, len(data)))


def page_texts(data):
    """The text on each page of the PDF."""
    doc = _open(data)
    return [doc.pageAtIndex_(i).string() or '' for i in range(doc.pageCount())]


def page_sizes(data):
    """[width, height] of each page in millimetres."""
    doc = _open(data)
    sizes = [doc.pageAtIndex_(i).boundsForBox_(Quartz.kPDFDisplayBoxMediaBox).size for i in range(doc.pageCount())]
    return [[round(s.width / 72 * 25.4), round(s.height / 72 * 25.4)] for s in sizes]


def page_links(data):
    """[page, page it leads to] for each link that stays in the PDF."""
    doc = _open(data)
    out = []
    for i in range(doc.pageCount()):
        for link in doc.pageAtIndex_(i).annotations():
            to = link.destination() or (link.action() and link.action().respondsToSelector_('destination') and link.action().destination())
            if link.type() == 'Link' and to:
                out.append([i, doc.indexForPage_(to.page())])
    return out
