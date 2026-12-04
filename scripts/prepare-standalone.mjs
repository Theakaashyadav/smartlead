import path from 'node:path';
import { access, cp, rm, mkdir } from 'node:fs/promises';
import {createRequire} from 'node:module';

const standalone=path.resolve('.next','standalone');
await access(path.join(standalone,'server.js'));
await mkdir(path.join(standalone,'scripts'),{recursive:true});
await cp(path.resolve('scripts','whatsapp-creative-ocr.mjs'),path.join(standalone,'scripts','whatsapp-creative-ocr.mjs'));
// OCR runs in a separate Node worker and loads bundled language files. Fail
// the build if tracing omitted any required runtime asset instead of letting
// a published worker silently fall back to a model download.
const resolveStandalone=createRequire(path.join(standalone,'package.json'));
const insideStandalone=async resolverPath=>{if(!resolverPath.startsWith(standalone+path.sep))throw new Error('OCR runtime assets were omitted from the standalone artifact.');await access(resolverPath);return resolverPath;};
const ocrWorker=await insideStandalone(resolveStandalone.resolve('tesseract.js/src/worker-script/node/index.js'));
await insideStandalone(resolveStandalone.resolve('tesseract.js-core/tesseract-core-lstm.wasm'));
for(const language of ['eng','hin'])await insideStandalone(path.join(path.dirname(resolveStandalone.resolve(`@tesseract.js-data/${language}`)),'4.0.0_best_int',`${language}.traineddata.gz`));
const resolveWorker=createRequire(ocrWorker);
for(const dependency of ['bmp-js','is-url','node-fetch','regenerator-runtime','wasm-feature-detect','zlibjs'])await insideStandalone(resolveWorker.resolve(dependency));
// Runtime sessions, databases and test fixtures must never ship in the server
// artifact, including when Windows tracing retains ignored runtime files.
const runtimeData=path.resolve(standalone,'data');
if(path.dirname(runtimeData)!==standalone)throw new Error('Invalid standalone runtime-data path.');
await rm(runtimeData,{recursive:true,force:true});
await cp(path.resolve('.next','static'),path.join(standalone,'.next','static'),{recursive:true});
try{await access('public');await cp('public',path.join(standalone,'public'),{recursive:true});}catch(error){if(error.code!=='ENOENT')throw error;}
console.log('Standalone server, static assets, and embedded worker are ready for publishing.');
