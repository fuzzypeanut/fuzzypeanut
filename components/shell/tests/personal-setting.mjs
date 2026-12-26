import assert from 'node:assert/strict'
import {test} from 'node:test'
import {checkedEffective, editable, inputFor, personalValue} from '../src/personal-setting.ts'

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

test('a tighter range preserves the stored choice and refuses a new one outside it',()=>{
  const policy=checkedEffective(days,{value:14,min:1,max:14,minSource:'server',maxSource:'organization'})
  assert.equal(inputFor(days,25,policy),'25')
  for (const invalid of ['', 'NaN', 'Infinity', '0', '15']) assert.throws(()=>personalValue(days,invalid,policy))
  assert.equal(personalValue(days,'1',policy),1)
  assert.equal(personalValue(days,'14',policy),14)
  assert.throws(()=>checkedEffective(days,{...policy,maxSource:null}))
  assert.throws(()=>checkedEffective(days,{...policy,value:15}))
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
