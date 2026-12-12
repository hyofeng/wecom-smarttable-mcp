import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { querySpec, parseQueryResult, queryFingerprint, orderRecordsById } from '../dist/query.js';
import { parseReadCursor, parseQueryCursor } from '../dist/cursor.js';
import { presentRecord, selectFields } from '../dist/protocol.js';
const fixture = JSON.parse(await readFile(new URL('fixtures/query-records.json', import.meta.url)));
const response = { retcode: 0, result: fixture.query_result };
const schema = { fields: fixture.columns, views: [], raw: {} };
const text = schema.fields.find(f => f.type_code === 1);
const select = schema.fields.find(f => f.id === fixture.filter_field_id);

test('真实查询响应解析单元格列表，保留记录及字段值', () => {
  const q = parseQueryResult(response, fixture.sheet_id, 3);
  assert.equal(q.records.length, 3);
  assert.equal(q.total, 7);
  assert.equal(q.hasMore, true);
  const chunk = { sheetId: fixture.sheet_id, raw: q.raw };
  for (const row of q.records) {
    const result = presentRecord(chunk, schema, row, 'id_example_document', schema.fields.map(f => f.id));
    assert.equal(result.fields[select.id].status, 'present');
    assert.deepEqual(result.fields[select.id].value, [select.options[0].id]);
    assert.ok(result.fields[text.id].text.length > 0);
  }
});

test('省略原始文本片段时，正文、状态、选项及链接保持一致', () => {
  const page = parseQueryResult(response, fixture.sheet_id, 3);
  const source = { sheetId: fixture.sheet_id, raw: page.raw };
  const fields = schema.fields.map(f => f.id);
  for (const row of page.records) {
    const full = presentRecord(source, schema, row, 'id_example_document', fields, true);
    const brief = presentRecord(source, schema, row, 'id_example_document', fields);
    assert.ok('fragments' in full.fields[text.id]);
    assert.equal('fragments' in brief.fields[text.id], false);
    for (const cell of Object.values(full.fields)) delete cell.fragments;
    assert.deepEqual(brief, full);
  }
});

test('服务端字段字典重排不改变请求字段和记录字段的输出顺序', () => {
  const ids = [text.id, select.id];
  const reversed = { ...schema, fields: [...schema.fields].reverse() };
  assert.deepEqual(selectFields(schema, ids), selectFields(reversed, ids));
  assert.deepEqual(selectFields(reversed, ids).map(field => field.id), ids);
  const page = parseQueryResult(response, fixture.sheet_id, 3);
  const source = { sheetId: fixture.sheet_id, raw: page.raw };
  assert.deepEqual(Object.keys(presentRecord(source, reversed, page.records[0], 'id_example_document', ids).fields), ids);
  assert.throws(() => selectFields(schema, ['id_example_unknown']), e => e.code === 'UNKNOWN_FIELD');
  assert.throws(() => selectFields(schema, [text.id, text.id]), e => e.code === 'INVALID_ARGUMENT');
});

test('输出字段和筛选字段可传完整名称，翻页按解析后的 ID 核对顺序', () => {
  assert.deepEqual(selectFields(schema, [text.name, select.id]), [text, select]);
  assert.deepEqual(selectFields(schema, [text.name, select.name], [text.id, select.id]), [text, select]);
  assert.deepEqual(selectFields(schema, undefined, [text.id]), [text]);
  assert.throws(() => selectFields(schema, [text.id, text.name]), e => e.code === 'INVALID_ARGUMENT');
  assert.throws(() => selectFields(schema, [select.name, text.name], [text.id, select.id]), e => e.code === 'INVALID_CURSOR');
  assert.throws(() => selectFields(schema, undefined, [text.name]), e => e.code === 'INVALID_CURSOR');
  const byName = { field_name: text.name, operator: 'contains', value: 'value_example_keyword' };
  const result = querySpec(schema, { conjunction: 'and', conditions: [byName] });
  assert.equal(result.conditions[0].fieldId, text.id);
  for (const condition of [{ ...byName, field_id: text.id }, { operator: 'contains', value: byName.value }]) {
    assert.throws(() => querySpec(schema, { conjunction: 'and', conditions: [condition] }), e => e.code === 'INVALID_ARGUMENT');
  }
});

test('相似字段名只提供候选，同名时拒绝猜测，字段 ID 始终精确匹配', () => {
  const renamed = { ...schema, fields: [{ ...text, name: '处理人(人员)' }, { ...select, name: '处理状态' }] };
  assert.throws(() => selectFields(renamed, ['处理人']), e => {
    assert.equal(e.code, 'UNKNOWN_FIELD');
    assert.deepEqual(e.details.candidates.map(f => f.id), [text.id]);
    assert.equal('options' in e.details.candidates[0], false);
    return true;
  });
  renamed.fields[1].name = renamed.fields[0].name;
  assert.throws(() => selectFields(renamed, ['处理人(人员)']), e => e.code === 'AMBIGUOUS_FIELD');
  assert.equal(selectFields(renamed, [select.id])[0].id, select.id);
  assert.throws(() => querySpec(schema, { conjunction: 'and', conditions: [
    { field_id: text.name, operator: 'contains', value: 'value_example_text' },
  ] }), e => e.code === 'UNKNOWN_FIELD');
});

test('字段类型决定真实筛选参数，文本与单选值使用不同协议', () => {
  const filter = { conjunction: 'or', conditions: [
    { field_id: text.id, operator: 'contains', value: 'value_example_text' },
    { field_id: select.id, operator: 'eq', value: select.options[0].id },
  ] };
  assert.deepEqual(querySpec(schema, filter), { conjunction: 2, conditions: [
    { fieldId: text.id, filterKeyType: 1, operator: 3, valueText: 'value_example_text' },
    { fieldId: select.id, filterKeyType: 17, operator: 1, valueSingleSelect: [select.options[0].id] },
  ] });
  assert.notEqual(queryFingerprint(filter, [text.id]), queryFingerprint(filter, [select.id]));
  for (const [condition,code] of [
    [{ field_id: 'id_example_missing', operator: 'eq', value: 'value_example_text' }, 'UNKNOWN_FIELD'],
    [{ field_id: select.id, operator: 'eq', value: 'value_example_unknown' }, 'UNKNOWN_OPTION'],
    [{ field_id: text.id, operator: 'eq', value: 'value_example_line1\nvalue_example_line2' }, 'UNSUPPORTED_FILTER'],
    [{ field_id: select.id, operator: 'contains', value: select.options[0].id }, 'UNSUPPORTED_FILTER'],
  ]) assert.throws(() => querySpec(schema, { conjunction: 'and', conditions: [condition] }), e => e.code === code);
});

test('查询子表、分页和命令不完整时拒绝成功，不把异常当作无匹配', () => {
  assert.throws(() => parseQueryResult(response, 'id_example_other_sheet', 3), e => e.code === 'PARSE_ERROR');
  for (const change of [r => { r.result.next_cursor = ''; }, r => { r.result.total = 1; },
    r => { r.result.mutation_json = 'invalid'; }, r => { r.result.data_initing = true; }]) {
    const r = structuredClone(response); change(r);
    assert.throws(() => parseQueryResult(r, fixture.sheet_id, 3));
  }
});

test('真实无匹配响应没有记录 delta，正确返回零而非解析失败', () => {
  const result = parseQueryResult({ retcode: 0, result: fixture.empty_query_result }, fixture.sheet_id, 3);
  assert.deepEqual(result.records, []);
  assert.equal(result.total, 0);
  assert.equal(result.hasMore, false);
  assert.equal(result.nextCursor, '');
});

test('真实按 ID 回读保留附件归属，查询 locator 不依赖整表分页位置', async () => {
  const fixture = JSON.parse(await readFile(new URL('fixtures/record-query.json', import.meta.url)));
  const schema = { fields: fixture.columns, views: [], raw: {} };
  const page = parseQueryResult({ retcode: 0, result: fixture.query_result }, fixture.sheet_id, 1);
  assert.equal(page.records[0].id, fixture.record_id);
  const result = presentRecord({ sheetId: fixture.sheet_id, raw: page.raw }, schema, page.records[0], 'id_example_document', schema.fields.map(f => f.id));
  const assets = Object.entries(result.fields).flatMap(([fieldId, cell]) => cell.assets.map(asset => ({ fieldId, asset })));
  assert.ok(assets.length > 0);
  for (const { fieldId, asset } of assets) {
    assert.deepEqual(asset.locator, { document_id: 'id_example_document', sheet_id: fixture.sheet_id,
      record_id: fixture.record_id, field_id: fieldId, asset_id: asset.id, source: 'record_query' });
    assert.equal('url' in asset, false);
  }
  const absent = parseQueryResult({ retcode: 0, result: fixture.missing_query_result }, fixture.sheet_id, 1);
  assert.equal(absent.total, 1); // 按 ID 查询的 total 是请求数量，不代表记录确实存在。
  assert.deepEqual(absent.records, []);
  assert.deepEqual(orderRecordsById(absent, [fixture.record_id]).unavailableIds, [fixture.record_id]);
});

test('批量回读按请求顺序返回，单独标记未返回的 ID，拒绝额外记录、截断及计数异常', () => {
  const page = parseQueryResult(response, fixture.sheet_id, 3);
  const [a, b, c] = page.records;
  const missing = 'id_example_missing';
  const ids = [c.id, missing, b.id, a.id];
  const batch = { ...page, total: ids.length, hasMore: false, nextCursor: '' };
  const ordered = orderRecordsById(batch, ids);
  assert.deepEqual(ordered.records, [c, b, a]);
  assert.deepEqual(ordered.unavailableIds, [missing]);
  assert.equal(ordered.raw, page.raw);
  assert.throws(() => orderRecordsById({ ...batch, hasMore: true }, ids), e => e.code === 'PARSE_ERROR');
  assert.throws(() => orderRecordsById({ ...batch, total: 3 }, ids), e => e.code === 'PARSE_ERROR');
  assert.throws(() => orderRecordsById(batch, [a.id, b.id, missing, 'id_example_extra']), e => e.code === 'PARSE_ERROR');
});

test('查询游标保留字段选择，拒绝损坏数据及不匹配的文档/子表', () => {
  const position = { v: 4, document_id: 'id_example_document', sheet_id: fixture.sheet_id,
    revision: 1, fingerprint: queryFingerprint({}, [text.id]), offset: 1, token: 'value_example_server_cursor', fields: [text.id], include_text_fragments: false };
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  assert.deepEqual(parseQueryCursor(encode(position), position.document_id, position.sheet_id), position);
  const brief = { ...position, include_text_fragments: false };
  assert.equal(parseQueryCursor(encode(brief), position.document_id, position.sheet_id).include_text_fragments, false);
  for (const input of ['invalid', encode(position) + '!', encode(null), encode({ ...position, revision: -1 }), encode({ ...position, v: 2 }),
    encode({ ...position, fields: [text.id, text.id] }),
    encode({ ...position, fields: [null] }), encode({ ...position, fingerprint: null }),
    encode({ ...position, document_id: 'id_example_other_document' })]) {
    assert.throws(() => parseQueryCursor(input, position.document_id, position.sheet_id), e => e.code === 'INVALID_CURSOR');
  }
});

test('普通读取游标同样验证字段和输出设置，损坏输入统一为 INVALID_CURSOR', () => {
  const position = { v: 3, document_id: 'id_example_document', sheet_id: fixture.sheet_id,
    revision: 1, offset: 1, fields: [text.id], include_text_fragments: false };
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  assert.deepEqual(parseReadCursor(encode(position), position.document_id, position.sheet_id), position);
  for (const value of ['invalid', encode(position) + '!', encode(null), encode({ ...position, fields: [null] }),
    encode({ ...position, fields: [text.id, text.id] }),
    encode({ ...position, fields: undefined }), encode({ ...position, include_text_fragments: 'false' })]) {
    assert.throws(() => parseReadCursor(value, position.document_id, position.sheet_id), e => e.code === 'INVALID_CURSOR');
  }
});

test('损坏的查询 delta/记录映射/单元格结构明确返回 PARSE_ERROR', () => {
  const corrupt = change => {
    const r = structuredClone(response);
    const commands = JSON.parse(r.result.mutation_json);
    change(commands[0][0].c);
    r.result.mutation_json = JSON.stringify(commands);
    return r;
  };
  for (const change of [c => { c.k2 = null; }, c => { c.k2.k1 = false; },
    c => { Object.values(c.k2.k1)[0].k2[0] = null; },
    c => { const cells = Object.values(c.k2.k1)[0].k2; cells.push(cells[0]); }]) {
    assert.throws(() => parseQueryResult(corrupt(change), fixture.sheet_id, 3), e => e.code === 'PARSE_ERROR');
  }
});
