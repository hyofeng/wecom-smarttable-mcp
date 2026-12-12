import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parseChunk, presentRecord, schemaFromRaw } from '../dist/protocol.js';
import { parseQueryResult, queryFingerprint, querySpec } from '../dist/query.js';

const fixture = JSON.parse(await readFile(new URL('fixtures/user-query.json', import.meta.url)));
const schema = schemaFromRaw(fixture.schema);
const [member, creator] = Object.values(fixture.schema.k5);
const assignee = 'id_example_assignee';
const filter = (value, field_id = assignee, operator = 'eq') => ({
  conjunction: 'and', conditions: [{ field_id, operator, value }],
});
const page = () => parseQueryResult({ retcode: 0, result: fixture.query_result }, fixture.sheet_id, 1);

test('人员按姓名、完整显示名、ID 或当前账号查询，共用相同的服务端条件和游标指纹', () => {
  const expected = { conjunction: 1, conditions: [
    { fieldId: assignee, filterKeyType: 7, operator: 3, valueUsers: [member.k1] },
  ] };
  for (const value of [member.k7, member.k2, member.k1, '@me']) {
    const actual = querySpec(schema, filter(value), member.k1);
    assert.deepEqual(actual, expected);
    assert.equal(queryFingerprint(actual, [assignee]), queryFingerprint(expected, [assignee]));
  }
  assert.deepEqual(querySpec(schema, filter(member.k7, assignee, 'contains')), expected);
  assert.notEqual(queryFingerprint(querySpec(schema, filter('@me'), creator.k1), [assignee]),
    queryFingerprint(expected, [assignee]));
  assert.throws(() => querySpec(schema, filter('@me')), e => e.code === 'CURRENT_USER_UNAVAILABLE');
});

test('创建人、最后编辑人和选项名称分别编码，单选 ID 继续有效，多选按包含指定选项查询', () => {
  const [topics, status] = ['topics', 'status'].map(key => schema.fields.find(f => f.id === 'id_example_' + key));
  const conditions = [
    ...filter(creator.k7, 'id_example_creator').conditions,
    ...filter(creator.k2, 'id_example_editor').conditions,
    ...filter(topics.options[0].name, topics.id, 'contains').conditions,
    ...filter(status.options[0].name, status.id).conditions,
  ];
  const result = querySpec(schema, { conjunction: 'or', conditions });
  assert.deepEqual(result, { conjunction: 2, conditions: [
    { fieldId: 'id_example_creator', filterKeyType: 10, operator: 3, valueCreatedUser: [creator.k1] },
    { fieldId: 'id_example_editor', filterKeyType: 11, operator: 3, valueModifiedUser: [creator.k1] },
    { fieldId: topics.id, filterKeyType: 9, operator: 3, valueSelects: [topics.options[0].id] },
    { fieldId: status.id, filterKeyType: 17, operator: 1, valueSingleSelect: [status.options[0].id] },
  ] });
  assert.deepEqual(querySpec(schema, filter(status.options[0].id, status.id)).conditions[0], result.conditions[3]);
  assert.deepEqual(querySpec(schema, filter(topics.options[0].id, topics.id, 'contains')).conditions[0], result.conditions[2]);
  assert.throws(() => querySpec(schema, filter(topics.options[0].name, topics.id)), e => e.code === 'UNSUPPORTED_FILTER');
});

test('一次筛出指定人员和多个状态，保留名称、ID 与 @me 的精确解析', () => {
  const raw = structuredClone(fixture.schema);
  const options = raw.k3.id_example_status.k17.k3;
  options.push({ k1: 'id_example_status_1', k2: 'value_example_option_status_1' });
  const spec = querySpec(schemaFromRaw(raw), { conjunction: 'and', conditions: [
    { field_id: assignee, operator: 'in', value: ['@me', creator.k7] },
    { field_name: raw.k3.id_example_status.k30, operator: 'not_in', value: [options[0].k2, options[1].k1] },
  ] }, member.k1);
  assert.deepEqual(spec, { conjunction: 1, conditions: [
    { fieldId: assignee, filterKeyType: 7, operator: 3, valueUsers: [member.k1, creator.k1] },
    { fieldId: 'id_example_status', filterKeyType: 17, operator: 4, valueSingleSelect: options.map(o => o.k1) },
  ] });
  for (const [id, key] of [['id_example_creator', 'valueCreatedUser'], ['id_example_editor', 'valueModifiedUser']]) {
    const condition = querySpec(schema, filter([member.k7], id, 'not_in')).conditions[0];
    assert.deepEqual(condition[key], [member.k1]);
    assert.equal(condition.operator, 4);
  }
  const topic = raw.k3.id_example_topics.k9.k3[0];
  const multiple = querySpec(schema, filter([topic.k2], 'id_example_topics', 'in'));
  assert.deepEqual(multiple.conditions[0], { fieldId: 'id_example_topics', filterKeyType: 9, operator: 3, valueSelects: [topic.k1] });
  assert.throws(() => querySpec(schema, filter([member.k7, 'value_example_unknown'], assignee, 'in')), e => e.code === 'UNKNOWN_USER');
  assert.throws(() => querySpec(schema, filter([options[0].k2, 'value_example_unknown'], 'id_example_status', 'not_in')), e => e.code === 'UNKNOWN_OPTION');
});

test('服务端空值条件不发送筛选值，类型和数量不符合操作符时明确拒绝', async () => {
  const input = JSON.parse(await readFile(new URL('fixtures/images-first-page.json', import.meta.url)));
  const { schema: fields } = parseChunk(input.data, 'id_example_000004', 0, 30);
  for (const type of [1, 5, 6, 7, 9, 17]) {
    const field_id = fields.fields.find(f => f.type_code === type).id;
    for (const [operator, code] of [['is_empty', 9], ['is_not_empty', 10]]) {
      const request = querySpec(fields, { conjunction: 'and', conditions: [{ field_id, operator }] });
      assert.deepEqual(request.conditions[0], { fieldId: field_id, filterKeyType: type, operator: code });
    }
  }
  for (const [operator, value] of [['is_empty', member.k1], ['is_not_empty', []], ['eq', [member.k7]],
    ['contains', undefined], ['in', []], ['in', member.k1], ['not_in', [null]], ['in', Array(21).fill(member.k1)]]) {
    assert.throws(() => querySpec(schema, filter(value, assignee, operator)), e => e.code === 'INVALID_ARGUMENT');
  }
  const text = fields.fields.find(f => f.type_code === 1);
  assert.throws(() => querySpec(fields, filter(['text'], text.id, 'in')), e => e.code === 'UNSUPPORTED_FILTER');
});

test('姓名只精确匹配，重名不猜测，只提供命中的候选，完整显示名或 ID 可以消歧', () => {
  const raw = structuredClone(fixture.schema);
  raw.k5[creator.k1].k7 = member.k7;
  raw.k5[creator.k1].k2 = member.k7 + '(other)';
  raw.k5.id_example_other = { k1: 'id_example_other', k2: 'value_example_unrelated', k7: '' };
  const sameName = schemaFromRaw(raw);
  assert.throws(() => querySpec(sameName, filter(member.k7)), e => {
    assert.equal(e.code, 'AMBIGUOUS_USER');
    assert.deepEqual(e.details.candidates.map(c => [c.id, c.display_name]), [
      [member.k1, member.k2], [creator.k1, raw.k5[creator.k1].k2],
    ]);
    return true;
  });
  for (const value of [member.k1, member.k2]) {
    assert.deepEqual(querySpec(sameName, filter(value)).conditions[0].valueUsers, [member.k1]);
  }
  assert.throws(() => querySpec(sameName, filter('value_example_name')), e => e.code === 'UNKNOWN_USER');
  assert.deepEqual(querySpec(sameName, filter('value_example_unrelated')).conditions[0].valueUsers, ['id_example_other']);
  const status = raw.k3.id_example_status.k17.k3;
  status.push({ ...status[0], k1: 'id_example_duplicate' });
  assert.throws(() => querySpec(schemaFromRaw(raw), filter(status[0].k2, 'id_example_status')), e => e.code === 'AMBIGUOUS_OPTION');
});

test('查询结果保留原始值，只显示所选人员、创建人和最后编辑人的 ID 和姓名', () => {
  const q = page();
  const fields = [assignee, 'id_example_creator', 'id_example_editor'];
  const result = presentRecord({ sheetId: fixture.sheet_id, raw: q.raw }, schema, q.records[0], 'id_example_doc', fields);
  assert.deepEqual(Object.keys(result.fields), fields);
  assert.deepEqual(result.fields[assignee], { status: 'present', value: [{ k1: member.k1 }],
    users: [{ id: member.k1, name: member.k7 }] });
  for (const id of fields.slice(1)) {
    assert.deepEqual(result.fields[id], { status: 'present', value: creator.k1, users: [{ id: creator.k1, name: creator.k7 }] });
  }
  assert.equal(JSON.stringify(result).includes(member.k2), false);
});

test('多人单元格按顺序显示，字典缺失的长数字 ID 不丢精度，损坏的人员数据明确报错', () => {
  const q = page();
  const row = q.records[0];
  const source = { sheetId: fixture.sheet_id, raw: q.raw };
  const read = () => presentRecord(source, schema, row, 'id_example_doc', [assignee]).fields[assignee];
  const longId = '9007199254740993';
  row.raw.k1[assignee].k7.push({ k1: longId }, { k1: creator.k1 });
  assert.deepEqual(read().users, [{ id: member.k1, name: member.k7 }, { id: longId, name: null },
    { id: creator.k1, name: creator.k7 }]);
  assert.deepEqual(querySpec(schema, filter(longId)).conditions[0].valueUsers, [longId]);
  for (const value of [null, {}, [null], [{ k1: 42 }]]) {
    row.raw.k1[assignee].k7 = value;
    assert.throws(read, e => e.code === 'PARSE_ERROR');
  }
  const raw = structuredClone(fixture.schema);
  raw.k5[member.k1].k1 = creator.k1;
  assert.throws(() => schemaFromRaw(raw), e => e.code === 'PARSE_ERROR');
});

test('没有人员字典时保留 ID，区分空数组与缺失单元格，不用其他字段的编辑人代替行级信息', async () => {
  const input = JSON.parse(await readFile(new URL('fixtures/images-first-page.json', import.meta.url)));
  const chunk = parseChunk(input.data, 'id_example_000004', 0, 30);
  const id = chunk.schema.fields.find(f => f.type_code === 7).id;
  const cell = row => presentRecord(chunk, chunk.schema, row, 'id_example_doc', [id]).fields[id];
  const row = chunk.records.find(r => r.raw.k1[id]?.k7.length);
  assert.deepEqual(cell(row).users, [{ id: row.raw.k1[id].k7[0].k1, name: null }]);
  assert.deepEqual(cell(chunk.records.find(r => r.raw.k1[id]?.k7.length === 0)).users, []);
  assert.deepEqual(cell(chunk.records.find(r => !r.raw.k1[id])), { status: 'not_returned', value: null });
  const q = page();
  delete q.raw.k2[q.records[0].id].k31;
  q.records[0].raw.k1[assignee].k31 = member.k1;
  const result = presentRecord({ sheetId: fixture.sheet_id, raw: q.raw }, schema, q.records[0], 'id_example_doc', ['id_example_editor']);
  assert.deepEqual(result.fields.id_example_editor, { status: 'not_returned', value: null });
});
