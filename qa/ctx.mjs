/* Shared context for the API sweep sections. */
import { Client } from './lib.mjs';

export const GOLD = await import('../tests/golden-data.ts');
export const devops = GOLD.GOLDEN.find(c => c.id === 'devops-missing-must');
export const java = GOLD.GOLDEN.find(c => c.id === 'java-strong');
export const sleep = ms => new Promise(r => setTimeout(r, ms));

export const rec = new Client('recruiter'), adm = new Client('admin'), nad = new Client('nadia'), pri = new Client('priya'), owen = new Client('owen'), anon = new Client('anon'), north = new Client('northgate');
await rec.login('recruiter@gennext.demo'); await adm.login('admin@gennext.demo'); await nad.login('nadia@gennext.demo');
await pri.login('priya@gennext.demo'); await owen.login('owen@gennext.demo'); await north.login('recruiter@northgate.demo');
export const pipeline = (await rec.get('/api/recruiter/pipeline')).data.candidates;
export const NADIA = pipeline.find(c => c.name === 'Nadia Rowe').id, PRIYA = pipeline.find(c => c.name === 'Priya Anand').id, OWEN = pipeline.find(c => c.name === 'Owen Castel').id;


