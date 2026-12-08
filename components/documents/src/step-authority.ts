import { Step } from 'prosemirror-transform';
import { schema } from './model/schema';

// The Rust authority passes only JSON. This bundle has no host bindings or module loader.
Object.assign(globalThis, {
  applyDocumentSteps(document: string, steps: string): string {
    let doc = schema.nodeFromJSON(JSON.parse(document));
    for (const value of JSON.parse(steps)) {
      const result = Step.fromJSON(schema, value).apply(doc);
      if (!result.doc) throw new Error('Invalid document step');
      doc = result.doc;
    }
    doc.check();
    return JSON.stringify(doc.toJSON());
  },
});
