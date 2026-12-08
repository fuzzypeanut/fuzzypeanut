import {describe,expect,it} from 'vitest';
import {Workbook} from '../src/model/workbook';
import {emptyDelta,workbookDelta} from '../src/native/delta';

describe('native workbook deltas',()=>{
  it('transmits sparse additions, deletions and formats without repeating the worksheet',()=>{
    const before=Workbook.blank().toJSON();
    const sheet=before.sheets[0];
    sheet.cells=[[1,2,{v:'existing'}],[1,3,{v:10}],[4,4,{v:'unchanged'}]];
    const after=structuredClone(before);
    after.sheets[0].cells=[[1,3,{v:10,s:{fill:'#abcdef'}}],[3,5,{f:'D2*2'}],[4,4,{v:'unchanged'}]];
    expect(workbookDelta(before,after)).toEqual({
      cells:[{sheet:sheet.id,entries:[[1,3,{v:10,s:{fill:'#abcdef'}}],[3,5,{f:'D2*2'}],[1,2,null]]}],
    });
  });

  it('records structural metadata and omits an unchanged workbook',()=>{
    const before=Workbook.blank().toJSON();
    expect(emptyDelta(workbookDelta(before,structuredClone(before)))).toBe(true);
    const after=structuredClone(before);
    after.sheets[0].name='Renamed';
    after.title='Changed';
    expect(workbookDelta(before,after)).toEqual({
      cells:[], sheets:[{id:before.sheets[0].id,name:'Renamed',meta:before.sheets[0].meta}], title:'Changed',
    });
  });
});
