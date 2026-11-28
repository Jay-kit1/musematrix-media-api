import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
import merge from '../lib/merge-media.js';
import mediaTools from '../lib/media-tools.js';

test('actual remux produces an MP4 containing both video and audio, sharing duplicate work', async t=>{
 let ffmpeg;
 try {ffmpeg=await mediaTools.ffmpegPath();}catch(error){if(process.env.RENDER==='true')throw error;t.skip('Local media verification requires FFmpeg');return;}
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'muse-merge-test-'));
 try {
  const v=path.join(dir,'v.mp4'),a=path.join(dir,'a.m4a');
  execFileSync(ffmpeg,['-v','error','-f','lavfi','-i','color=size=160x90:rate=10','-t','0.5','-an','-c:v','libx264',v]);
  execFileSync(ffmpeg,['-v','error','-f','lavfi','-i','sine=frequency=440','-t','0.5','-vn','-c:a','aac',a]);
  let downloads=0;
  const download=async(url,file,limit)=>{downloads++;const src=url.endsWith('v')?v:a;const size=(await fs.stat(src)).size;assert.ok(size<limit);await fs.copyFile(src,file);return size;};
  const url='https://cdn.example/test-'+Date.now();
  assert.equal(merge.prepareMergedFile(url+'v',url+'a',download).status,'preparing');
  const [one,two]=await Promise.all([merge.mergedFile(url+'v',url+'a',download),merge.mergedFile(url+'v',url+'a',download)]);
  assert.equal(merge.prepareMergedFile(url+'v',url+'a',download).status,'ready');
  assert.equal(downloads,2);assert.equal(one.path,two.path);
  const args=['-hide_banner','-i',one.path,'-t','0.1','-f','null','-'];
  let stderr='';
  try {execFileSync(ffmpeg,args,{stdio:['ignore','pipe','pipe']});}catch(e){assert.fail(String(e.stderr));}
  // Probe without decoding a whole file, checking actual stream declarations.
  try{execFileSync(ffmpeg,['-hide_banner','-i',one.path],{stdio:['ignore','pipe','pipe']});}catch(e){stderr=String(e.stderr);}
  assert.match(stderr,/Video: h264/);assert.match(stderr,/Audio: aac/);
 } finally {await fs.rm(dir,{recursive:true,force:true});}
});
