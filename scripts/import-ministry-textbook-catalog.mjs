import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const academicYear = process.argv[2] ?? '2026-2027';
if (!/^\d{4}-\d{4}$/.test(academicYear)) {
  throw new Error('Pass the academic year as YYYY-YYYY.');
}

const yearPath = academicYear.replace('-', '_');
const catalogSources = [
  {
    stage: 'preparatory',
    url: 'https://studentbooks.moe.gov.eg/Books/Books-Preparatory/books.json',
  },
  {
    stage: 'secondary',
    url: 'https://studentbooks.moe.gov.eg/Books/Books-sec/books.json',
  },
];

const ordinals = new Map([
  ['الأول', 1],
  ['الثاني', 2],
  ['الثالث', 3],
]);
const grades = new Map();
const sourceStageNames = new Map([
  ['الإعدادية', 'الإعدادي'],
  ['الثانوي العام', 'الثانوي'],
]);

for (const stage of ['الإعدادي', 'الثانوي']) {
  const stageCode = stage === 'الإعدادي' ? 'prep' : 'sec';
  for (const [ordinal, number] of ordinals) {
    grades.set(`${stage}|الصف ${ordinal} ${stage}`, `${stageCode}${number}`);
  }
}

function normalizeGrade(stage, grade) {
  const code = grades.get(`${sourceStageNames.get(stage) ?? stage}|${grade}`);
  if (!code) throw new Error(`Unknown Ministry grade: ${stage} / ${grade}`);
  return code;
}

function normalizeTerm(value) {
  if (value.includes('الأول')) return 1;
  if (value.includes('الثاني')) return 2;
  throw new Error(`Unknown Ministry term: ${value}`);
}

const items = [];
for (const source of catalogSources) {
  const response = await fetch(source.url, { signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`Ministry catalog request failed (${response.status}): ${source.url}`);

  const records = await response.json();
  if (!Array.isArray(records)) throw new Error(`Invalid Ministry catalog format: ${source.url}`);

  for (const record of records) {
    const url = new URL(record.link);
    if (
      url.protocol !== 'https:' ||
      url.hostname !== 'elearnningcontent.blob.core.windows.net' ||
      !url.pathname.includes(`/${yearPath}/`)
    ) {
      throw new Error(`Unexpected or mismatched Ministry resource URL: ${record.link}`);
    }

    items.push({
      academicYear,
      stage: source.stage,
      gradeCode: normalizeGrade(record.stage, record.grade),
      gradeNameAr: record.grade,
      term: normalizeTerm(record.term),
      termNameAr: record.term,
      subjectNameAr: record.subject,
      resourceTitleAr: record.type,
      format: path.extname(url.pathname).slice(1).toLowerCase(),
      sourceCatalogUrl: source.url,
      sourceUrl: url.href,
      sourceStatus: 'listed_by_ministry',
      localCopyStatus: 'not_downloaded',
    });
  }
}

const output = {
  academicYear,
  source: 'https://studentbooks.moe.gov.eg/Books/',
  fetchedAt: new Date().toISOString(),
  note: 'Local catalog metadata only; linked resources remain hosted by the Ministry.',
  itemCount: items.length,
  items,
};
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(scriptDir, '..');
const outputPath = path.join(projectRoot, 'curriculum', 'catalogs', `${academicYear}.json`);
fs.mkdirSync(path.dirname(outputPath), { recursive: true });
fs.writeFileSync(outputPath, `${JSON.stringify(output, null, 2)}\n`, 'utf8');
console.log(`Saved ${items.length} Ministry catalog entries to ${path.relative(projectRoot, outputPath)}.`);
