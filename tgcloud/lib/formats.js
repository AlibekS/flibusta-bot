export const FORMAT_BUTTONS = {
  epub: '📘 EPUB',
  fb2: '📄 FB2',
  mobi: '📱 MOBI',
  pdf: '📕 PDF',
  djvu: '📗 DJVU',
  txt: '📝 TXT',
  rtf: '📝 RTF',
  doc: '📝 DOC',
  docx: '📝 DOCX',
  download: '💾 Оригинал',
};

// Оригинал, залитый пользователем, скачивается как download, а его настоящий
// формат пишется через точку: 'download.epub' → кнопка «EPUB».
export const formatLabel = (format) => {
  const [base, ext] = format.split('.');
  return FORMAT_BUTTONS[ext] ?? FORMAT_BUTTONS[base];
};
export const FORMATS = Object.keys(FORMAT_BUTTONS);
export const DEFAULT_FORMATS = ['epub', 'fb2', 'mobi'];
