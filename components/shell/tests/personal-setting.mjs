import assert from 'node:assert/strict'
import {test} from 'node:test'
import {checkedEffective, editable, inputFor, personalValue, managedDraft, managedValue, mayLock, sharingNotice} from '../src/setting-value.ts'

const common={id:'org.example.notes.view',title:'View',description:'A preference',levels:['server','organization','personal']}
const view={...common,rule:'override',type:'choice',choices:['Grid','List']}
const list={...common,rule:'merge',type:'list'}
const days={...common,rule:'limit',type:'number'}

test('only a personal choice can be sent, including false, zero and the empty string',()=>{
  for(const [type,draft,value] of [['number','0',0],['boolean','false',false],['text','','']]) {
    const field={...common,type,levels:['personal']}
    assert.equal(personalValue(field,draft,null),value)
    assert.equal(inputFor(field,value,null),draft)
  }
  assert.deepEqual(personalValue(view,'List',null),{value:'List',locked:false})
  assert.throws(()=>personalValue(view,'Missing',null))
  for (const extra of [{private:true},{referenceType:'org.example.notes.page'},
    {perResource:'org.example.notes.folder'},{levels:['server']}]) {
    assert.equal(editable({...view,...extra}),false)
    assert.throws(()=>personalValue({...view,...extra},'Grid',null))
  }
})

test('a computed personal number has one source and no write or reset path',()=>{
  const field = {...common,type:'number',levels:['personal'],readOnly:true}
  const usage = {source:'personal',value:0}
  assert.deepEqual(checkedEffective(field,usage),usage)
  assert.equal(editable(field),false)
  assert.throws(()=>personalValue(field,'123',usage))
  for (const invalid of [null,undefined,123,{source:'server',value:12},{...usage,locked:false},
    {...usage,value:'path'},{...usage,value:Infinity},{...usage,name:'extra'}]) {
    assert.throws(()=>checkedEffective(field,invalid))
  }
  for (const extra of [{private:true},{type:'text'},{levels:['server','personal']},{rule:'limit'}]) {
    assert.throws(()=>checkedEffective({...field,...extra},usage))
  }
  for (const level of ['server','organization']) {
    const malformed = {...field,levels:[level]}
    assert.throws(()=>managedDraft(malformed,level,undefined))
    assert.throws(()=>managedValue(malformed,level,{input:'123',locked:false}))
  }
})

test('the lock controls the displayed choice without rewriting the saved one',()=>{
  const saved={value:'List',locked:false}
  const policy=checkedEffective(view,{source:'organization',value:'Grid',locked:true})
  assert.equal(inputFor(view,saved,policy),'Grid')
  assert.throws(()=>personalValue(view,'List',policy))
  assert.equal(inputFor(view,saved,{...policy,locked:false}),'List')
  assert.equal(inputFor(view,undefined,{...policy,locked:false}),'Grid')
  assert.throws(()=>checkedEffective(view,{value:'Grid',source:'other'}))
  assert.throws(()=>checkedEffective(view,{value:'Other',source:'server'}))
  assert.throws(()=>checkedEffective(view,undefined))
})

test('a built-in default has a typed value but no lock or declared source',()=>{
  const plain = {...common,type:'boolean',levels:['personal']}
  const off = checkedEffective(plain,{value:false,source:null})
  assert.equal(inputFor(plain,undefined,off),'false')
  assert.equal(inputFor(plain,true,off),'true')
  assert.equal(personalValue(plain,inputFor(plain,undefined,off),off),false)
  const fallback = {value:'Grid',source:null}
  assert.deepEqual(checkedEffective(view,fallback),fallback)
  assert.equal(inputFor(view,undefined,fallback),'Grid')
  assert.throws(()=>checkedEffective(view,{...fallback,locked:true}))
  assert.throws(()=>checkedEffective(view,{...fallback,value:'Bogus'}))
  assert.throws(()=>checkedEffective(view,{value:'Grid'}))
  assert.throws(()=>checkedEffective({...common,type:'number',readOnly:true,levels:['personal']},{value:42,source:null}))
})

test('a tighter range preserves the stored choice and refuses a new one outside it',()=>{
  const policy=checkedEffective(days,{value:14,min:1,max:14,minSource:'server',maxSource:'organization'})
  assert.equal(inputFor(days,25,policy),'25')
  for (const invalid of ['', 'NaN', 'Infinity', '0', '15']) assert.throws(()=>personalValue(days,invalid,policy))
  assert.equal(personalValue(days,'1',policy),1)
  assert.equal(personalValue(days,'14',policy),14)
  assert.throws(()=>checkedEffective(days,{...policy,maxSource:null}))
  assert.throws(()=>checkedEffective(days,{...policy,value:15}))
  for (const valueSource of [null,...days.levels]) {
    const answer = {...policy,valueSource}
    assert.deepEqual(checkedEffective(days,answer),answer)
    assert.equal(inputFor(days,25,answer),'25')
  }
  for (const valueSource of [false,'unknown',42,{},['server']]) {
    assert.throws(()=>checkedEffective(days,{...policy,valueSource}))
  }
  const local = {...days,levels:['organization','personal']}
  assert.throws(()=>checkedEffective(local,{...policy,minSource:'organization',valueSource:'server'}))
})

test('the line editor keeps inherited entries separate and accepts 10,000 personal entries',()=>{
  const values=Array.from({length:10000},(_,i)=>'user-'+i)
  const merged=checkedEffective(list,[{value:'server',source:'server'},{value:'organization',source:'organization'},
    ...values.map(value=>({value,source:'personal'}))])
  const draft=inputFor(list,values,merged)
  assert.deepEqual(personalValue(list,draft,merged),values)
  assert.throws(()=>personalValue(list,draft+'\nextra',merged))
  assert.deepEqual(personalValue(list,'',merged),[])
  assert.throws(()=>inputFor(list,['line\nbreak'],merged))
  assert.throws(()=>inputFor(list,[''],merged))
  assert.throws(()=>checkedEffective(list,[{source:'other',value:'a'}]))
})

test('application editors never become managed draft or write inputs',()=>{
  const member = {levels:['organization'],type:'number',perResource:'app.member',editor:'application',private:true}
  const collections = {levels:['organization'],type:'list',referenceType:'app.collection',editor:'application',private:true}
  for (const field of [member, collections]) {
    assert.throws(()=>managedDraft(field,'organization',undefined))
    assert.throws(()=>managedValue(field,'organization',{input:'42',locked:false,min:'',max:''}))
  }
})

test('changed application policies retain their signed kind and only higher levels can lock',()=>{
  for (const level of ['server','organization']) {
    const stored = {value:'List',locked:true}
    const draft = managedDraft(view,level,stored)
    assert.deepEqual(managedValue(view,level,draft),stored)
    assert.deepEqual(managedValue(list,level,managedDraft(list,level,['one','two'])),['one','two'])
    assert.throws(()=>managedValue(view,level,{...draft,input:'unknown'}))
    assert.throws(()=>managedDraft(list,level,['first\nsecond']))
    assert.throws(()=>managedDraft({...view,levels:['personal']},level,stored))
    assert.throws(()=>managedValue({...view,referenceType:'calendar'},level,draft))
  }
  const twoLevels = {...view,levels:['server','organization']}
  assert.deepEqual(managedDraft(twoLevels,'server',{value:'List',locked:true}).input,'List')
  assert.throws(()=>managedDraft(twoLevels,'organization',{value:'List',locked:true}))
  assert.throws(()=>managedDraft(twoLevels,'server',{value:'List',locked:0}))
  assert.equal(mayLock(twoLevels,'server'),true)
  assert.equal(mayLock(twoLevels,'organization'),false)
  assert.throws(()=>managedValue(twoLevels,'organization',{input:'List',locked:true}))
})

test('managed limits preserve zero and one-sided bounds and reject empty, nonfinite and inverted ranges',()=>{
  const field = {...common,rule:'limit',type:'number'}
  for (const bounds of [{min:0},{max:-1},{min:0,max:0},{min:0.5,max:1}]) {
    assert.deepEqual(managedValue(field,'organization',managedDraft(field,'organization',bounds)),bounds)
  }
  for (const [min,max] of [['',''],['7','3'],['','Infinity'],['NaN','']]) {
    assert.throws(()=>managedValue(field,'server',{input:'',locked:false,min,max}))
  }
  assert.throws(()=>managedDraft(field,'organization',0))
})

test('organization sharing describes only the selected policy and distinguishes missing counts from zero',()=>{
  const id='org.fuzzypeanut.contacts.organization-sharing'
  assert.equal(sharingNotice('server',id,5),undefined)
  assert.equal(sharingNotice('organization',view.id,5),undefined)
  for (const missing of [undefined,null,'1',NaN,-1,1.5,Number.MAX_SAFE_INTEGER+1]) {
    assert.match(sharingNotice('organization',id,missing),/unavailable/)
  }
  assert.match(sharingNotice('organization',id,0),/^0 address books are shared/)
  assert.match(sharingNotice('organization',id,1),/^1 address book is shared/)
  assert.match(sharingNotice('organization',id,12),/^12 address books are shared.*leaves existing shares in place/)
})

test('only an override with a lower declared scope can lock the editor',()=>{
  const locked = {source:'organization',value:'Grid',locked:true}
  for (const [field,source] of [
    [view,'personal'],
    [{...view,levels:['organization','server']},'organization'],
    [{...view,rule:undefined,levels:['personal']},'personal']
  ]) assert.throws(()=>checkedEffective(field,{...locked,source}))
  assert.throws(()=>inputFor(view,{value:'Grid',locked:0},null))
  assert.throws(()=>personalValue(view,null,checkedEffective(view,locked)))
  assert.equal(personalValue(view,null,checkedEffective(view,{...locked,locked:false})),null)
  assert.equal(personalValue({...common,type:'text'},'',null),'')
})

test('a collapsed range permits its one value and clearing the saved choice',()=>{
  const range=checkedEffective(days,{value:7,min:7,max:7,minSource:'server',maxSource:'server'})
  assert.equal(inputFor(days,30,range),'30')
  assert.equal(personalValue(days,null,range),null)
  assert.equal(personalValue(days,'7',range),7)
  for (const choice of ['6','8','30']) assert.throws(()=>personalValue(days,choice,range))
})
