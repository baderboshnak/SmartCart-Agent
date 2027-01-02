import { gunzipSync, inflateRawSync } from 'node:zlib';

const SHUFERSAL_INDEX = 'https://prices.shufersal.co.il/FileObject/UpdateCategory';
const SHUFERSAL_FILES = 'https://pricesprodpublic.blob.core.windows.net';
const CARREFOUR_INDEX = 'https://prices.carrefour.co.il';
const CERBERUS_INDEX = 'https://url.publishedprices.co.il';
const LAIBCATALOG_INDEX = 'https://laibcatalog.co.il';
const FILE_LIMIT = 32 * 1024 * 1024;
/** One answer, with its file. Each request has its own limit, because saving a full list in between takes longer. */
const REQUEST_TIMEOUT_MS = 60_000;
const options = () => ({ signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), redirect: 'error', cache: 'no-store' }) as const;

export interface PublishedFile {
  name: string;
  download: () => Promise<Response>;
}

export async function listShufersalFiles(storeId: string, category: number): Promise<PublishedFile[]> {
  const query = new URLSearchParams({ catID: String(category), storeId: String(Number(storeId)) });
  const response = await fetch(`${SHUFERSAL_INDEX}?${query}`, options());
  if (!response.ok) throw new Error('Shufersal’s published file index is unavailable.');
  const html = await response.text();
  return [...html.matchAll(/href="([^"]*pricesprodpublic\.blob\.core\.windows\.net[^"]+)"/giu)].flatMap(match => {
    const url = new URL(match[1]!.replaceAll('&amp;', '&'));
    const name = url.pathname.split('/').at(-1);
    return url.origin === SHUFERSAL_FILES && name ? [{ name, download: () => fetch(url, options()) }] : [];
  });
}

export async function listCarrefourFiles(): Promise<PublishedFile[]> {
  const response = await fetch(`${CARREFOUR_INDEX}/`, options());
  if (!response.ok) throw new Error('Carrefour’s published file index is unavailable.');
  const html = await response.text();
  const path = html.match(/\bconst path\s*=\s*['"](\d{8})['"]/u)?.[1];
  const listing = html.match(/\bconst files\s*=\s*(\[[\s\S]*?\])\s*;/u)?.[1];
  const files: unknown = listing && JSON.parse(listing);
  if (!path || !Array.isArray(files)) throw new Error('Carrefour’s published file index is invalid.');
  return files.flatMap((file: { name?: unknown } | null) => {
    const name = file?.name;
    return typeof name === 'string' ? [{ name, download: () => fetch(`${CARREFOUR_INDEX}/${path}/${encodeURIComponent(name)}`, options()) }] : [];
  });
}

/** Victory, Mahsanei Hashuk and H. Cohen publish here, with the files of all the chain's branches in one list. */
export async function listLaibcatalogFiles(chainId: string): Promise<PublishedFile[]> {
  const response = await fetch(`${LAIBCATALOG_INDEX}/webapi/api/getfiles?${new URLSearchParams({ edi: chainId })}`, options());
  if (!response.ok) throw new Error('The published file index is unavailable.');
  const files: unknown = await response.json();
  if (!Array.isArray(files)) throw new Error('The published file index is invalid.');
  return files.flatMap((file: { fileName?: unknown } | null) => {
    const name = file?.fileName;
    return typeof name === 'string'
      ? [{ name, download: () => fetch(`${LAIBCATALOG_INDEX}/webapi/${chainId}/${encodeURIComponent(name)}`, options()) }] : [];
  });
}

/** Accounts without a password, which these chains give the public for reading their price files. */
export type CerberusAccount = 'Keshet' | 'RamiLevi' | 'TivTaam' | 'politzer';

export async function listCerberusFiles(username: CerberusAccount, searches: string[]): Promise<PublishedFile[]> {
  const cookies = new Map<string, string>();
  async function request(path: string, fields?: Record<string, string>) {
    const headers = new Headers({ Accept: 'text/html,application/json,application/gzip' });
    if (cookies.size) headers.set('Cookie', [...cookies.values()].join('; '));
    const response = await fetch(`${CERBERUS_INDEX}${path}`, {
      ...options(), redirect: 'manual', headers,
      method: fields ? 'POST' : 'GET', body: fields ? new URLSearchParams(fields) : undefined
    });
    for (const header of response.headers.getSetCookie()) {
      const pair = header.split(';', 1)[0]!;
      const separator = pair.indexOf('=');
      if (separator > 0) cookies.set(pair.slice(0, separator), pair);
    }
    return response;
  }
  async function csrfToken(path: string) {
    const response = await request(path);
    if (!response.ok) throw new Error('The published file index is unavailable.');
    const token = (await response.text()).match(/<meta[^>]*\bname=["']csrftoken["'][^>]*\bcontent=["']([^"']+)["']/iu)?.[1];
    if (!token) throw new Error('The published file index did not return a session token.');
    return token;
  }

  // These accounts give read-only access to the public price transparency files.
  const login = await request('/login/user', { username, password: '', csrftoken: await csrfToken('/login') });
  await login.body?.cancel();
  if (login.status !== 302) throw new Error('The published file index could not be opened.');
  const csrftoken = await csrfToken('/file');
  const names = new Set<string>();
  for (const search of searches) {
    const response = await request('/file/json/dir', {
      sEcho: '1', iDisplayStart: '0', iDisplayLength: '500', cd: '/', sSearch: search, csrftoken
    });
    if (!response.ok) throw new Error('The published file index is unavailable.');
    const listing = await response.json();
    if (listing?.error || !Array.isArray(listing?.aaData) || Number(listing.iTotalDisplayRecords) > listing.aaData.length) {
      throw new Error('The published file index is incomplete.');
    }
    for (const file of listing.aaData) if (typeof file?.fname === 'string') names.add(file.fname);
  }
  return [...names].map(name => ({ name, download: () => request(`/file/d/${encodeURIComponent(name)}`) }));
}

// Rami Levy's online branch publishes a single XML entry in a ZIP with a .gz extension.
function inflateXmlZip(buffer: Buffer) {
  if (buffer.length < 30 || (buffer.readUInt16LE(6) & 0x09) !== 0) throw new Error('Unexpected price archive format.');
  const method = buffer.readUInt16LE(8);
  const compressed = buffer.readUInt32LE(18);
  const size = buffer.readUInt32LE(22);
  const nameEnd = 30 + buffer.readUInt16LE(26);
  const start = nameEnd + buffer.readUInt16LE(28);
  const end = start + compressed;
  if (size > FILE_LIMIT || end > buffer.length || !/\.xml$/iu.test(buffer.toString('utf8', 30, nameEnd))) {
    throw new Error('The price archive does not contain a bounded XML file.');
  }
  const entry = buffer.subarray(start, end);
  const xml = method === 8 ? inflateRawSync(entry, { maxOutputLength: FILE_LIMIT }) : method === 0 ? entry : null;
  if (!xml || xml.length !== size) throw new Error('The XML entry in the price archive is invalid.');
  return xml;
}

export async function readPublishedXml(response: Response) {
  if (!response.ok || Number(response.headers.get('content-length')) > FILE_LIMIT || !response.body) {
    throw new Error('The published file is unavailable.');
  }
  let size = 0;
  const blocks: Uint8Array[] = [];
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > FILE_LIMIT) throw new Error('The published file is too large.');
    blocks.push(chunk);
  }
  const buffer = Buffer.concat(blocks);
  const xml = buffer[0] === 0x1f && buffer[1] === 0x8b ? gunzipSync(buffer, { maxOutputLength: FILE_LIMIT }) :
    buffer.length >= 4 && buffer.readUInt32LE() === 0x04034b50 ? inflateXmlZip(buffer) : buffer;
  const encoding = xml[0] === 0xff && xml[1] === 0xfe ? 'utf-16le' :
    xml[0] === 0xfe && xml[1] === 0xff ? 'utf-16be' :
    xml.subarray(0, 128).toString('ascii').match(/\bencoding=["'](windows-1255|iso-8859-8(?:-i)?)["']/iu)?.[1] ?? 'utf-8';
  return new TextDecoder(encoding, { fatal: true }).decode(xml);
}
