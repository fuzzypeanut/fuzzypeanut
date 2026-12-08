import { readFile, writeFile } from 'node:fs/promises';
import { test, expect } from 'vitest';
import { chartsDeck, imageDeck, mastersDeck, arrangementDeck, businessDeck } from '../src/samples';
import { exportOdp } from '../src/io/odp/export';
import { importOdp } from '../src/io/odp/import';
import { exportPptx } from '../src/io/pptx/export';
import { importPptx } from '../src/io/pptx/import';
import { plainText } from '../src/model/text';

function technicalMasters() {
  const doc = mastersDeck();
  const second = structuredClone(doc.masters[0]);
  second.id = 'alternate-master';
  second.name = 'Technical master';
  second.background = { color: '#182436' };
  doc.masters.push(second);
  doc.layouts.find(layout => layout.id === doc.slides[2].layoutId)!.masterId = second.id;
  doc.slides[0].animations = [{id: 'appearance', elementId: doc.slides[0].elements[0].id, effect: 'appear', trigger: 'click', delay: 0, duration: 1}];
  return doc;
}

const folder = process.env.FP_OFFICE_FIXTURES;
test.skipIf(!folder)('generate or edit independent Office client fixtures', async () => {
  const formats = {
    odp: { load: importOdp, save: exportOdp },
    pptx: { load: importPptx, save: exportPptx },
  } as const;
  for (const [extension, format] of Object.entries(formats)) {
    for (const [key, make] of Object.entries({business:businessDeck, charts:chartsDeck, images:imageDeck, technical:arrangementDeck, masters:technicalMasters})) {
      const stem = `${folder}/${key}-${extension}`;
      if (!process.env.FP_OFFICE_REIMPORT) {
        await writeFile(`${stem}.${extension}`, (await format.save(make())).data);
        continue;
      }
      const {doc, issues} = await format.load(new Uint8Array(await readFile(`${stem}-impress.${extension}`)));
      const original = make();
      expect(doc.slides.length, stem).toBe(original.slides.length);
      expect(doc.size, stem).toEqual(original.size);
      const text = doc.slides.flatMap(slide => slide.elements).find(element => element.type === 'shape' && plainText(element.text).trim());
      if (key === 'masters' && extension === 'pptx') expect(doc.slides[0].animations[0]?.effect, stem).toBe('appear');
      if (key === 'charts') {
        expect(doc.slides.some(slide => slide.elements.some(element => element.type === 'table')), stem).toBe(true);
        const chart = doc.slides.flatMap(slide => slide.elements).find(element => element.type === 'chart');
        expect(chart, stem).toMatchObject({categories: ['Q1', 'Q2', 'Q3', 'Q4'], series: [
          expect.objectContaining({values: [12, 19, 15, 24]}),
          expect.objectContaining({values: [8, 11, 17, 14]}),
        ]});
      }
      if (!text || text.type !== 'shape') throw new Error(`No editable text in ${stem}`);
      text.text.paragraphs[0].runs[0].text = 'FuzzyPeanut native edit';
      await writeFile(`${stem}-edited.${extension}`, (await format.save(doc)).data);
      console.log(stem, issues.map(issue => issue.feature));
    }
  }
});
