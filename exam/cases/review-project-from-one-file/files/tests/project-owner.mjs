import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {writeFakeTools} from './process/fake-project-tools.ts';
import {projectFileSchema} from '../src/project/project-file.ts';
import {createProject} from '../src/project/github-project.ts';
import {exec} from '../src/project/tools.ts';
const dir=mkdtempSync(join(process.cwd(),'gh-'));
try {
  writeFakeTools(dir);
  const state=join(dir,'gh.json');
  const read=()=>JSON.parse(readFileSync(state,'utf8'));
  const run=(bin,args,opt)=>exec(join(dir,bin),args,{...opt,env:{FAKE_GH_STATE:state}});
  const create=opts=>createProject(projectFileSchema.parse({name:'widget',owner:'acme',...opts}),{run,say(){},webhookAddress:()=>false,stateDir:dir});
  const other={project:'second',visibility:'public',description:'Different product'};
  const empty={owner:'acme',name:'widget',default_branch:'main',private:true,description:'Reserved',objects:{},refs:{},labels:[],milestones:[],issues:[],protection:{}};
  const accepted=[];
  for(const kind of ['reserved','different project']) {
    writeFileSync(state,JSON.stringify({viewer:'acme',repos:kind==='reserved'?{'acme/widget':empty}:{}}));
    if(kind==='different project') await create({project:'first',visibility:'private',description:'Internal prototype'});
    const before=read();
    const refused=await create(other).then(()=>false,()=>true);
    if(!refused || JSON.stringify(read())!==JSON.stringify(before)) accepted.push(kind);
  }
  assert.deepEqual(accepted,[]);
} finally { rmSync(dir,{recursive:true,force:true}); }
