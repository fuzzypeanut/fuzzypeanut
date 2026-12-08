import json
import pathlib
import sys
import time
import uno
from com.sun.star.beans import PropertyValue

def prop(name, value):
    v = PropertyValue()
    v.Name = name
    v.Value = value
    return v

resolver = uno.getComponentContext().ServiceManager.createInstanceWithContext(
    "com.sun.star.bridge.UnoUrlResolver", uno.getComponentContext())
for attempt in range(50):
    try:
        ctx = resolver.resolve("uno:pipe,name=fp_format;urp;StarOffice.ComponentContext")
        break
    except Exception:
        time.sleep(.2)
else:
    raise RuntimeError("Impress did not start")
desktop = ctx.ServiceManager.createInstanceWithContext("com.sun.star.frame.Desktop", ctx)
def shapes(page):
    for i in range(page.Count):
        shape = page.getByIndex(i)
        yield shape
        if shape.ShapeType.endswith('GroupShape'):
            yield from shapes(shape)
def appearance_count(node):
    count = int(str(getattr(node, 'AttributeName', '')).lower() in ('visibility', 'style.visibility'))
    if hasattr(node, 'createEnumeration'):
        children = node.createEnumeration()
        while children.hasMoreElements():
            count += appearance_count(children.nextElement())
    return count

def inspect(file):
    source = uno.systemPathToFileUrl(str(file))
    doc = desktop.loadComponentFromURL(source, "_blank", 0, (
        prop("Hidden", True), prop("ReadOnly", False),
        prop("UpdateDocMode", uno.getConstantByName("com.sun.star.document.UpdateDocMode.NO_UPDATE")),
        prop("MacroExecutionMode", uno.getConstantByName("com.sun.star.document.MacroExecMode.NEVER_EXECUTE"))))
    assert doc and doc.supportsService("com.sun.star.presentation.PresentationDocument"), file
    decks = doc.getDrawPages()
    types, text, charts, notes = {}, [], [], []
    for idx in range(decks.Count):
        page = decks.getByIndex(idx)
        for shape in shapes(page):
            kind = shape.ShapeType.rsplit(".", 1)[-1]
            types[kind] = types.get(kind, 0) + 1
            if hasattr(shape, "String") and shape.String:
                text.append(shape.String)
            if kind == "OLE2Shape" and shape.Model and hasattr(shape.Model, "getData"):
                data = shape.Model.getData()
                charts.append({"rows": data.getRowDescriptions(), "columns": data.getColumnDescriptions(), "values": data.getData()})
        if hasattr(page, 'getNotesPage'):
            notes += [s.String for s in shapes(page.getNotesPage()) if hasattr(s, 'String') and s.String]
    appear = sum(appearance_count(decks[i].getAnimationNode()) for i in range(decks.Count))
    if file.name == 'masters-pptx.pptx':
        assert appear == 1, (file, appear)
    if file.name in ('charts-odp.odp', 'charts-pptx.pptx'):
        assert len(charts) == 4 and tuple(charts[0]['rows']) == ('Q1', 'Q2', 'Q3', 'Q4'), (file, charts)
        assert charts[0]['values'][0] == (12.0, 8.0), (file, charts)
    data = dict(appear=appear, file=file.name, slides=decks.Count, masters=doc.getMasterPages().Count, sizes=[decks[0].Width,decks[0].Height],
                types=types, charts=charts, text=text, notes=notes)
    print(json.dumps(data), flush=True)
    assert decks.Count and text, file
    if '-browser' in file.stem:
        assert any('Edited in the Presentations browser' in t for t in text), file
    elif '-edited' in file.stem:
        assert any('FuzzyPeanut native edit' in t for t in text), file
    else:
        ext = file.suffix
        name = 'Impress MS PowerPoint 2007 XML' if ext == '.pptx' else 'impress8'
        doc.storeToURL(uno.systemPathToFileUrl(str(file.with_stem(file.stem+'-impress'))), (prop("FilterName", name), prop("Overwrite", True)))
        pdf = file.with_suffix('.client.pdf')
        doc.storeToURL(uno.systemPathToFileUrl(str(pdf)), (prop("FilterName", 'impress_pdf_Export'), prop("Overwrite", True)))
    doc.close(True)
for filename in sys.argv[1:]:
    inspect(pathlib.Path(filename).resolve())
desktop.terminate()
