// Test-only fake for pdfkit (pdfkit 0.21 pulls ESM-only fontkit, which Jest cannot load).
// Every method returns the same object, so chained calls like doc.fontSize(10).text('x') still work.
function PDFDocument() {
    const self = new Proxy(
        {},
        { get: (_target, prop) => (prop === 'then' ? undefined : () => self) }
    );
    return self;
}
PDFDocument.default = PDFDocument;
PDFDocument.__esModule = true;
module.exports = PDFDocument;
