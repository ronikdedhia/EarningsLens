import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

function referer(url: string): string {
  try {
    const host = new URL(url).hostname;
    if (/nseindia\.(com|in)$/.test(host)) return 'https://www.nseindia.com/';
  } catch { /* fall through */ }
  return 'https://www.bseindia.com/';
}

export const CURL_ARGS = (url: string, maxSeconds = 30) => [
  '-sL',
  '--proto', '=https,http',
  '-H', `Referer: ${referer(url)}`,
  '-H', 'User-Agent: Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  '--max-time', String(maxSeconds),
  '--output', '-',
  // URL last, after "--", so a value starting with "-" can never be read as a curl option
  '--', url,
];

export async function fetchPdfBuffer(url: string, opts: { maxSeconds?: number; maxMb?: number } = {}): Promise<Buffer> {
  const { stdout } = await execFileAsync('curl', CURL_ARGS(url, opts.maxSeconds), { encoding: 'buffer', maxBuffer: (opts.maxMb ?? 50) * 1024 * 1024 });
  if (stdout.slice(0, 4).toString() !== '%PDF') {
    throw new Error('Not a PDF (got HTML — URL expired or blocked)');
  }
  return stdout;
}

export async function fetchPdfText(url: string): Promise<string> {
  const buffer = await fetchPdfBuffer(url);
  const pdfParse = (await import('pdf-parse')).default;
  const { text } = await pdfParse(buffer);
  return text;
}

/**
 * 2026-12-20: text per page (investor presentations: each fact keeps the slide it came from).
 * Same text as fetchPdfText, collected page by page through pdf-parse's pagerender hook, which
 * renders pages one after another, so the array is in page order.
 */
export async function fetchPdfPages(url: string): Promise<string[]> {
  const buffer = await fetchPdfBuffer(url);
  const pdfParse = (await import('pdf-parse')).default;
  const pages: string[] = [];
  type TextItem = { str: string; transform: number[] };
  type PageData = { getTextContent: (o: object) => Promise<{ items: TextItem[] }> };
  await pdfParse(buffer, {
    pagerender: async (pageData: PageData) => {
      const content = await pageData.getTextContent({ normalizeWhitespace: false, disableCombineTextItems: false });
      let lastY: number | undefined, text = '';
      for (const item of content.items) {
        text += lastY === undefined || lastY === item.transform[5] ? item.str : `\n${item.str}`;
        lastY = item.transform[5];
      }
      pages.push(text);
      return text;
    },
  });
  return pages;
// 2026-12-20: annual reports are 200–400 pages and often 10–40 MB, so they get a longer download
// and text per page: the notes are found by page and cited by PDF page number (1-based).
// Same text as pdf-parse's default renderer, one string per page.
export async function fetchPdfPages(url: string): Promise<string[]> {
  const buffer = await fetchPdfBuffer(url, { maxSeconds: 180, maxMb: 120 });
  const pdfParse = (await import('pdf-parse')).default;
  const pages: string[] = [];
  await pdfParse(buffer, {
    pagerender: async (page: { pageIndex?: number; getTextContent: () => Promise<{ items: Array<{ str: string; transform: number[] }> }> }) => {
      const { items } = await page.getTextContent();
      let lastY: number | undefined, text = '';
      for (const item of items) {
        text += lastY === undefined || lastY === item.transform[5] ? item.str : `\n${item.str}`;
        lastY = item.transform[5];
      }
      pages[page.pageIndex ?? pages.length] = text;
      return text;
    },
  });
  return Array.from(pages, p => p ?? '');
}
