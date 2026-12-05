/* Generates the PDF fixtures used by the sweep and the UI walk (needs Playwright). */
import { createRequire } from 'node:module';
const require = createRequire('/opt/node22/lib/node_modules/');
const { chromium } = require('playwright');
const GOLD = await import('../tests/golden-data.ts');
const pick = id => GOLD.GOLDEN.find(c => c.id === id);
const b = await chromium.launch(); const p = await b.newPage();
const pdf = async (name, text) => { const esc = text.replace(/&/g, '&amp;').replace(/</g, '&lt;'); await p.setContent(`<html><body style="font:14px/1.5 Helvetica,Arial;padding:40px;white-space:pre-wrap">${esc}</body></html>`); await p.pdf({ path: new URL(`./fixtures/${name}.pdf`, import.meta.url).pathname, format: 'A4' }); };
await pdf('cv-java', pick('java-strong').cv); await pdf('jd-java', pick('java-strong').jd);
await pdf('cv-devops', pick('devops-missing-must').cv); await pdf('jd-devops', pick('devops-missing-must').jd);
await b.close(); console.log('fixtures written');
