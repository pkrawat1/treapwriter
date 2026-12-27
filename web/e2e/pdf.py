"""Reads the PDFs that page.pdf() makes, with what macOS brings along (Quartz
through PyObjC). Where that is missing a test that needs it is skipped."""
import firefox

try:
    import Quartz
    from Foundation import NSData
except ImportError:
    Quartz = None


def page_texts(data):
    """The text on each page of the PDF."""
    if Quartz is None:
        raise firefox.Unsupported('reading a PDF needs PyObjC (Quartz)')
    doc = Quartz.PDFDocument.alloc().initWithData_(NSData.dataWithBytes_length_(data, len(data)))
    return [doc.pageAtIndex_(i).string() or '' for i in range(doc.pageCount())]
