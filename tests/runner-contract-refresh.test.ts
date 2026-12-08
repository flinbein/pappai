import {configuredApp} from './configured-app.mjs';
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import {createService} from '../src/server.ts';

const configurationSchema={type:'object',additionalProperties:false,required:['settings'],properties:{
  settings:{type:'object',additionalProperties:false,properties:{features:{type:'object'}}},
}};

function installFixture(directory:string,version:string) {
  const entrypoint=join(directory,`runner-${version}.cjs`);
  const document={version:'1',description:`usage documentation ${version}`};
  const event={type:'event',version:'1',description:`usage event ${version}`};
  const contract={appInstances:true,appDocuments:{'agent.usage':document},instanceFeatures:{'agent.usage.updated':event},
    runConfigurationSchema:configurationSchema};
  writeFileSync(entrypoint,`
    process.send({type:'runnerReady',payload:${JSON.stringify(contract)}});
    process.on('message',message=>{
      if (message.type==='close') return process.disconnect();
      if (message.type!=='runnerCall') return;
      const {id,method,data}=message;
      const result=method==='@instance.update' ? {configuration:data.configuration} : {};
      process.send({type:'runnerReply',payload:{id,result}});
    });
  `);
  return entrypoint;
}

test('runner restart applies the refreshed APP feature contract to its persistent instance',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'pappai-runner-contract-refresh-'));
  const install=join(dir,'fixture');
  mkdirSync(install);
  const first=installFixture(install,'first');
  const replacement=installFixture(install,'replacement');
  const db=new DatabaseSync(':memory:');
  const service=createService({db,origin:'http://localhost',runnerRoot:dir});
  t.after(async()=>{await service.close();db.close();rmSync(dir,{recursive:true,force:true});});
  await service.initialized;
  const admin=service.store.ensureAdmin('runner-contract@example.test');
  const call=(node:string,method:string,data:unknown={})=>service.controller.call(admin.id,{node,method,data,timeoutMs:3000});
  await call('~','$.runners.add',{name:'fixture',entrypoint:first});
  const {id}=await configuredApp(call,'~',{name:'Codex',permissions:null,source:{manifest:{instance:{settings:{features:{}}}}}});
  await call(id,'$.app.runnerConfiguration.set',{configuration:'instance',runner:'fixture'});
  await call(id,'$.lifecycle.start');

  const initial=service.controller.help(admin.id,{node:id,features:true});
  assert.equal(initial['agent.usage']?.description,'usage documentation first');
  assert.equal(initial['agent.usage.updated']?.description,'usage event first');

  await call('~','$.runners.restart',{name:'fixture',entrypoint:replacement});
  assert.equal(service.runner.configurations().find(runner=>runner.name==='fixture')?.appDocuments?.['agent.usage']?.description,
    'usage documentation replacement');
  let latest:any;
  for (let attempt=0;attempt<100;attempt++) {
    latest=service.controller.help(admin.id,{node:id,features:true});
    const app=await call(id,'$.app.get');
    if (latest['agent.usage']?.description==='usage documentation replacement' &&
        latest['agent.usage.updated']?.description==='usage event replacement' && !app.manifestChanged) break;
    await delay(20);
  }
  const applied=await call(id,'$.app.get');
  assert.equal(latest['agent.usage']?.description,'usage documentation replacement');
  assert.equal(latest['agent.usage.updated']?.description,'usage event replacement');
  assert.equal((await call(id,'$.app.get')).manifestChanged,false);
});
