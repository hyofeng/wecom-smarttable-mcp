import { inflateSync } from 'node:zlib';
import { requireData, WecomError } from './errors.js';

// 将已实测网页协议的数字键解析集中在此；MCP 入口使用语义化参数。
type Raw = Record<string, any>;
export const fieldTypes: Record<number, string> = {
  1: 'TEXT', 2: 'NUMBER', 3: 'CHECKBOX', 4: 'DATE_TIME', 5: 'IMAGE', 6: 'ATTACHMENT',
  7: 'USER', 8: 'URL', 9: 'MULTIPLE_SELECT', 10: 'CREATED_USER', 11: 'MODIFIED_USER',
  12: 'CREATED_TIME', 13: 'MODIFIED_TIME', 14: 'PROGRESS', 15: 'PHONE', 16: 'EMAIL',
  17: 'SINGLE_SELECT', 18: 'LINK_RECORDS', 19: 'FORMULA', 20: 'LOOKUP', 21: 'TWO_WAY_LINK_RECORDS',
};
export interface Field { id: string; name: string; type_code: number; type: string; is_primary: boolean; options?: { id: string; name: string }[] }
interface SheetUser { id: string; name: string | null; display_name: string | null }
export interface Schema { fields: Field[]; views: Raw[]; users: Map<string, SheetUser>; raw: Raw }
export function fieldByName(schema: Schema, name: string): Field {
  const exact = schema.fields.filter(field => field.name === name);
  if (exact.length === 1) return exact[0];
  const matches = exact.length ? exact : schema.fields.filter(field => field.name.includes(name));
  const candidates = matches.slice(0, 10).map(({ id, name, type }) => ({ id, name, type }));
  const details = { field_name: name, candidate_count: matches.length, candidates };
  if (exact.length) throw new WecomError('AMBIGUOUS_FIELD', '存在同名字段，请按字段 ID 指定。', details);
  throw new WecomError('UNKNOWN_FIELD', '找不到完整字段名。请核对候选或用 wecom_table_structure 确认字段 ID。', details);
}

export function selectFields(schema: Schema, requested?: string[], cursorFields?: string[]) {
  const keys = requested ?? cursorFields;
  if (!keys) return schema.fields;
  const byId = new Map(schema.fields.map(field => [field.id, field]));
  const columns = keys.map(key => {
    const field = byId.get(key);
    if (field) return field;
    if (!requested) throw new WecomError('INVALID_CURSOR', '游标中的字段 ID 不在当前子表中。');
    return fieldByName(schema, key);
  });
  const ids = columns.map(field => field.id);
  if (new Set(ids).size !== ids.length) throw new WecomError('INVALID_ARGUMENT', 'fields 不能重复选择同一字段。');
  if (cursorFields && (ids.length !== cursorFields.length || ids.some((id, i) => id !== cursorFields[i]))) {
    throw new WecomError('INVALID_CURSOR', '后续页的字段和顺序须与第一页一致，可省略 fields 沿用上一页。');
  }
  return columns;
}
export interface Chunk {
  sheetId: string; revision: number; total: number; start: number; end: number;
  records: { id: string; raw: Raw }[]; schema?: Schema; workbook: Raw[]; raw: Raw;
}
interface AssetIdentity { document_id: string; sheet_id: string; record_id: string; field_id: string; asset_id: string }
export type Locator = AssetIdentity & ({ chunk_start: number; chunk_size: number } | { source: 'record_query' });
export interface Asset {
  kind: 'image' | 'attachment'; id: string; name: string; url: string;
  size: number | null; width?: number; height?: number; extension?: string; source?: string;
}

export function parseJson(input: string, label: string): any {
  try { return JSON.parse(input); } catch { throw new WecomError('PARSE_ERROR', `${label}不是有效 JSON；没有使用截断文本代替。`); }
}

// 首个分块的人员字典属于当前子表。k7 是姓名，k2 可能带有组织等显示信息。
function sheetUsers(directory: Raw = {}) {
  requireData(directory && typeof directory === 'object' && !Array.isArray(directory), '子表人员字典结构变化。');
  const users = new Map<string, SheetUser>();
  for (const [id, user] of Object.entries(directory)) {
    requireData(id && user?.k1 === id && (user.k2 === undefined || typeof user.k2 === 'string')
      && (user.k7 === undefined || typeof user.k7 === 'string'), '子表人员 ID 或姓名结构变化。');
    users.set(id, { id, name: user.k7 || user.k2 || null, display_name: user.k2 || null });
  }
  return users;
}

export function schemaFromRaw(raw: Raw): Schema {
  requireData(raw && raw.k3 && Array.isArray(raw.k4), '智能表格字段或视图结构不完整。');
  const fields: Field[] = Object.entries(raw.k3).map(([id, value]) => {
    const field = value as Raw;
    requireData(typeof field.k30 === 'string' && Number.isInteger(field.k31), '字段缺少名称或真实类型。');
    const type = field.k31;
    const options = field[`k${type}`]?.k3;
    return { id, name: field.k30, type_code: type, type: fieldTypes[type] || `UNKNOWN_${type}`, is_primary: raw.k9 === id,
      ...([9, 17].includes(type) && Array.isArray(options) ? { options: options.map((v: Raw) => ({ id: v.k1, name: v.k2 })) } : {}) };
  });
  const views = raw.k4.map((v: Raw) => {
    requireData(typeof v.k30 === 'string' && typeof v.k31 === 'string' && Number.isInteger(v.k32), '视图元数据不完整。');
    const properties = v[`k${v.k32}`];
    const filter = properties?.k8;
    if (filter) requireData(Array.isArray(filter.k2), '保存的视图筛选结构发生变化。');
    return { id: v.k30, name: v.k31, type_code: v.k32, records_scope_supported: 'table_only',
      saved_filter: filter ? { conjunction_code: filter.k1, conditions: filter.k2.map((c: Raw) => ({
        field_id: c.k30, field_name: fields.find(f => f.id === c.k30)?.name || null,
        field_type_code: c.k31, operator_code: c.k32, value: c[`k${c.k31}`] ?? null })) } : null,
      sort: (properties?.k9 || []).map((s: Raw) => ({ field_id: s.k1, descending: Boolean(s.k2) })),
      group: (properties?.k7 || []).map((s: Raw) => ({ field_id: s.k1, descending: Boolean(s.k2) })) };
  });
  return { fields, views, users: sheetUsers(raw.k5), raw };
}

export function parseChunk(data: Raw, sheetId: string, requestedStart: number, requestedEnd: number): Chunk {
  requireData(data && data.padType === 'smartsheet', '响应没有确认智能表格类型。');
  if (data.dataIniting) throw new WecomError('DATA_NOT_READY', '网页接口仍在初始化数据，请稍后重新读取。');
  requireData(data.sheetId === sheetId && Number.isInteger(data.rev), '响应子表 ID 或版本不匹配。');
  const texts = data.initialAttributedText?.text;
  requireData(Array.isArray(texts) && texts.length === 1, '分块数量变化；拒绝遗漏额外数据块。');
  const text = texts[0];
  requireData(typeof text.smartsheet === 'string' && typeof text.workbook === 'string', '缺少智能表格压缩内容或子表目录。');
  let decoded: string;
  try { decoded = inflateSync(Buffer.from(text.smartsheet, 'base64'), { maxOutputLength: 64 * 1024 * 1024 }).toString('utf8'); }
  catch { throw new WecomError('PARSE_ERROR', '智能表格内容解压失败或超过 64 MiB 安全上限。'); }
  const groups = parseJson(decoded, '智能表格压缩内容');
  requireData(Array.isArray(groups) && groups.every(Array.isArray), '智能表格命令分组结构发生变化。');
  const commands: Raw[] = groups.flat();
  requireData(commands.every(c => c.v === 5 && [3005, 3028].includes(c.t) && c.c?.k1 === sheetId), '存在未支持的智能表格命令或版本；没有静默跳过。');
  const initial = commands.filter(c => c.t === 3005);
  const deltas = commands.filter(c => c.t === 3028);
  requireData(initial.length <= 1 && deltas.length <= 1, '出现重复的表格或记录分块命令。');
  const schema = initial.length ? schemaFromRaw(initial[0].c.k3) : undefined;
  const delta = deltas[0]?.c.k2;
  const map = delta?.k1 || {};
  const ranks = delta?.k6?.k1 || initial[0]?.c.k3?.k16?.k1 || {};
  const ids = Object.keys(map);
  requireData(ids.every(id => typeof ranks[id] === 'string'), '记录缺少行顺序，不能可靠定位附件。');
  ids.sort((a, b) => ranks[a] < ranks[b] ? -1 : ranks[a] > ranks[b] ? 1 : 0);
  const { total_record_count: total, start_row_index: start, end_row_index: end } = text;
  requireData(Number.isInteger(total) && total >= 0 && Number.isInteger(start) && Number.isInteger(end), '缺少真实总数或分页范围。');
  requireData(start === requestedStart && end <= requestedEnd, '接口返回的分页范围与请求不一致。');
  requireData(start >= total || end >= start, '仍有记录但分页范围没有前进。');
  const expected = Math.max(0, Math.min(end + 1, total) - start);
  if (ids.length !== expected) throw new WecomError('INCOMPLETE_DATA', '记录数量与分页范围不符；未把不完整结果作为成功返回。', { expected, actual: ids.length, start, end, total });
  const workbook = parseJson(text.workbook, '子表目录');
  requireData(Array.isArray(workbook) && workbook.every(v => typeof v.id === 'string' && typeof v.name === 'string' && typeof v.type === 'string'), '子表目录结构无效。');
  return { sheetId, revision: data.rev, total, start, end, schema, workbook, raw: delta || {}, records: ids.map(id => ({ id, raw: map[id] })) };
}

export function cellsFor(record: Raw): Raw {
  requireData(record.k1 && typeof record.k1 === 'object' && !Array.isArray(record.k1), '分块接口的记录字段映射发生变化。');
  return record.k1;
}

export function assetsFor(cell: Raw | undefined): Asset[] {
  if (!cell || ![5, 6].includes(cell.k30)) return [];
  const list = cell[`k${cell.k30}`];
  if (list === undefined) return [];
  requireData(Array.isArray(list), '图片或附件字段不是数组，无法证明文件完整性。');
  return list.map((f: Raw): Asset => {
    if (cell.k30 === 5) {
      requireData(typeof f.k1 === 'string' && typeof f.k2 === 'string' && typeof f.k3 === 'string', '图片缺少真实 ID、文件名或地址。');
      return { kind: 'image', id: f.k1, name: f.k2, url: f.k3, size: null,
        ...(typeof f.k4 === 'number' ? { width: f.k4 } : {}), ...(typeof f.k5 === 'number' ? { height: f.k5 } : {}) };
    }
    requireData(typeof f.k4 === 'string' && typeof f.k1 === 'string' && typeof f.k6 === 'string', '附件缺少真实文件 ID、文件名或来源地址。');
    return { kind: 'attachment', id: f.k4, name: f.k1, url: f.k6, size: typeof f.k2 === 'number' ? f.k2 : null,
      extension: f.k3, source: f.k7 };
  });
}

function presentUser(schema: Schema, id: unknown) {
  requireData(typeof id === 'string' && id.length > 0, '人员字段缺少有效的字符串 ID。');
  return { id, name: schema.users.get(id)?.name ?? null };
}

export function presentRecord(chunk: Pick<Chunk, 'sheetId' | 'raw'> & Partial<Pick<Chunk, 'start' | 'end'>>, schema: Schema, row: { id: string; raw: Raw }, docId: string, selected: string[], includeTextFragments = false) {
  requireData((chunk.start === undefined) === (chunk.end === undefined), '附件定位器的整表分块范围不完整。');
  const location = chunk.start !== undefined && chunk.end !== undefined
    ? { chunk_start: chunk.start, chunk_size: chunk.end - chunk.start + 1 }
    : { source: 'record_query' as const };
  const cells = cellsFor(row.raw);
  const metadata = chunk.raw.k2?.[row.id];
  const fieldsById = new Map(schema.fields.map(field => [field.id, field]));
  requireData(Object.keys(cells).every(id => fieldsById.has(id)), '记录中出现字段定义未包含的字段，拒绝静默遗漏。');
  const values: Raw = {};
  for (const id of selected) {
    const field = fieldsById.get(id);
    requireData(field, '选择的字段不在当前表结构中。');
    const cell = cells[field.id];
    if (cell) requireData(cell.k30 === field.type_code, '记录字段类型与字段定义不一致。');
    if ([5, 6].includes(field.type_code)) {
      values[field.id] = { status: cell ? 'present' : 'not_returned', assets: assetsFor(cell).map(asset => {
        const { url: _privateUrl, ...publicAsset } = asset;
        return { ...publicAsset, locator: { document_id: docId, sheet_id: chunk.sheetId, record_id: row.id,
          ...location, field_id: field.id, asset_id: asset.id } satisfies Locator };
      }) };
    } else if (field.type_code === 7 && cell?.k7 !== undefined) {
      requireData(Array.isArray(cell.k7), '人员单元格不是人员列表。');
      values[field.id] = { status: 'present', value: cell.k7, users: cell.k7.map((user: Raw) => presentUser(schema, user?.k1)) };
    } else if (field.type_code === 10 || (field.type_code === 11 && metadata?.k31)) {
      // 查询结果可能带行级最后编辑人。普通分块里的单元格 k31 只说明该格的编辑人。
      const value = field.type_code === 10 ? metadata?.k2 : metadata.k31;
      values[field.id] = { status: metadata ? 'present' : 'unavailable', value: value || null,
        ...(value ? { users: [presentUser(schema, value)] } : {}) };
    } else if (field.type_code === 1) {
      const fragments = cell?.k1;
      if (fragments !== undefined) requireData(Array.isArray(fragments) && fragments.every(v => typeof v.k2 === 'string'), '文本片段结构变化。');
      const text = (fragments || []).map((v: Raw) => v.k2).join('');
      values[field.id] = { status: cell ? 'present' : 'not_returned', text, ...(includeTextFragments ? { fragments: fragments || [] } : {}),
        text_links: [...new Set<string>(text.match(/https?:\/\/[^\s<>]+/g) || [])].map(url => ({ url, kind: 'text_link', downloadable_as_attachment: false })) };
    } else {
      const value = cell?.[`k${field.type_code}`];
      values[field.id] = { status: value !== undefined ? 'present' : cell ? 'unresolved' : 'not_returned', value: value ?? null,
        ...([9, 17].includes(field.type_code) && Array.isArray(value) ? { options: value.map(id => ({ id, name: field.options?.find(o => o.id === id)?.name || null })) } : {}),
        ...(cell?.k3601 ? { computed_result: parseJson(cell.k3601, '派生字段结果') } : {}) };
    }
  }
  return { id: row.id, fields: values };
}
