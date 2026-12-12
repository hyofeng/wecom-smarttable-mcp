import { createHash } from 'node:crypto';
import { requireData, WecomError } from './errors.js';
import { fieldByName, parseJson, type Field, type Schema } from './protocol.js';

export interface QueryFilter {
  conjunction: 'and' | 'or';
  conditions: { field_id?: string; field_name?: string; operator: 'eq' | 'contains'; value: string }[];
}

function resolveUserId(schema: Schema, value: string, currentUserId?: string) {
  if (value === '@me') {
    if (!currentUserId) throw new WecomError('CURRENT_USER_UNAVAILABLE', '会话未返回当前用户 ID，请改用姓名或人员 ID。');
    return currentUserId;
  }
  if (schema.users.has(value)) return value;
  const candidates = [...schema.users.values()].filter(user => user.name === value || user.display_name === value);
  if (candidates.length > 1) {
    throw new WecomError('AMBIGUOUS_USER', '子表中有同名人员，请用候选的完整显示名或人员 ID 指定。', { candidates });
  }
  if (candidates.length === 1) return candidates[0].id;
  // 记录可含字典中没有的人员。显式数字 ID 始终按字符串传递，不能转换成 JS 数字。
  if (/^[1-9]\d*$/.test(value)) return value;
  throw new WecomError('UNKNOWN_USER', '当前子表的人员信息中未找到此姓名。请核对完整姓名或人员 ID，查询本人可用 @me。');
}

function resolveOptionId(field: Field, value: string) {
  const options = field.options ?? [];
  if (options.some(option => option.id === value)) return value;
  const candidates = options.filter(option => option.name === value);
  if (!candidates.length) throw new WecomError('UNKNOWN_OPTION', '筛选值须为该字段已有的选项名称或 ID。', { field_id: field.id });
  if (candidates.length > 1) {
    throw new WecomError('AMBIGUOUS_OPTION', '此字段有同名选项，请用选项 ID 指定。', { field_id: field.id, candidates });
  }
  return candidates[0].id;
}

export function querySpec(schema: Schema, filter: QueryFilter, currentUserId?: string) {
  if (!['and', 'or'].includes(filter.conjunction) || !filter.conditions.length || filter.conditions.length > 20) {
    throw new WecomError('INVALID_ARGUMENT', '查询需要 1–20 个条件及 and/or 连接方式。');
  }
  return { conjunction: filter.conjunction === 'and' ? 1 : 2, conditions: filter.conditions.map(condition => {
    if ((condition.field_id === undefined) === (condition.field_name === undefined)) {
      throw new WecomError('INVALID_ARGUMENT', '每个查询条件须且只能提供 field_id 或 field_name 其中一个。');
    }
    const field = condition.field_name !== undefined
      ? fieldByName(schema, condition.field_name)
      : schema.fields.find(f => f.id === condition.field_id);
    if (!field) throw new WecomError('UNKNOWN_FIELD', '查询条件包含不存在或不可读取的字段 ID。');
    if (typeof condition.value !== 'string' || !condition.value.length || condition.value.length > 4096) {
      throw new WecomError('INVALID_ARGUMENT', '筛选值需要 1–4096 字符。');
    }
    const common = { fieldId: field.id, filterKeyType: field.type_code };
    if (field.type_code === 1 && ['eq', 'contains'].includes(condition.operator)) {
      if (condition.operator === 'eq' && /[\r\n]/.test(condition.value)) {
        throw new WecomError('UNSUPPORTED_FILTER', '服务端对含换行文本的相等查询与读取值不一致；目前 eq 仅支持单行查询值，请改用单行关键词 contains。');
      }
      return { ...common, operator: condition.operator === 'eq' ? 1 : 3, valueText: condition.value };
    }
    if (field.type_code === 17 && condition.operator === 'eq') {
      return { ...common, operator: 1, valueSingleSelect: [resolveOptionId(field, condition.value)] };
    }
    if (field.type_code === 9 && condition.operator === 'contains') {
      return { ...common, operator: 3, valueSelects: [resolveOptionId(field, condition.value)] };
    }
    if (field.type_code === 7 && (condition.operator === 'eq' || condition.operator === 'contains')) {
      return { ...common, operator: 3, valueUsers: [resolveUserId(schema, condition.value, currentUserId)] };
    }
    if (field.type_code === 10 && condition.operator === 'eq') {
      return { ...common, operator: 3, valueCreatedUser: [resolveUserId(schema, condition.value, currentUserId)] };
    }
    if (field.type_code === 11 && condition.operator === 'eq') {
      return { ...common, operator: 3, valueModifiedUser: [resolveUserId(schema, condition.value, currentUserId)] };
    }
    throw new WecomError('UNSUPPORTED_FILTER', 'TEXT、USER 支持 eq/contains，CREATED_USER、MODIFIED_USER、SINGLE_SELECT 支持 eq，MULTIPLE_SELECT 支持 contains。',
      { field_id: field.id, field_type: field.type, operator: condition.operator });
  }) };
}

export function queryFingerprint(spec: unknown, fields: string[]) {
  return createHash('sha256').update(JSON.stringify({ spec, fields })).digest('hex');
}

function isObject(value: any): value is Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function parseQueryResult(response: any, sheetId: string, limit: number) {
  requireData(isObject(response) && response.retcode === 0 && isObject(response.result), '筛选查询缺少明确的成功结果。');
  const result = response.result;
  if (result.data_initing) throw new WecomError('DATA_NOT_READY', '查询数据仍在初始化，请稍后重新查询。');
  requireData(result.data_initing === false && Number.isSafeInteger(result.total) && result.total >= 0
    && typeof result.has_more === 'boolean' && typeof result.next_cursor === 'string'
    && typeof result.mutation_json === 'string', '筛选查询的分页结构发生变化。');
  const groups = parseJson(result.mutation_json, '筛选查询记录');
  requireData(Array.isArray(groups) && groups.length === 1 && Array.isArray(groups[0]) && groups[0].length === 1, '筛选查询命令数量发生变化。');
  const command = groups[0][0];
  requireData(command?.t === 3028 && command.v === 5 && command.c?.k1 === sheetId, '筛选查询命令类型、版本或子表不匹配。');
  const delta = command.c.k2 === undefined ? {} : command.c.k2;
  requireData(isObject(delta), '筛选查询记录 delta 无效。');
  const map = delta.k1 === undefined ? {} : delta.k1;
  requireData(isObject(map), '筛选查询记录映射无效。');
  const records = Object.entries(map).map(([id, row]: [string, any]) => {
    requireData(Array.isArray(row?.k2), '筛选查询单元格结构发生变化。');
    const cells: Record<string, any> = Object.create(null);
    for (const cell of row.k2) {
      requireData(isObject(cell) && typeof cell.k100 === 'string' && cell.k100.length > 0
        && !Object.hasOwn(cells, cell.k100), '筛选查询单元格缺少字段 ID 或字段重复。');
      cells[cell.k100] = cell;
    }
    return { id, raw: { k1: cells } };
  });
  requireData(records.length <= limit && records.length <= result.total
    && (result.has_more ? records.length > 0 && result.next_cursor.length > 0 : result.next_cursor === ''), '筛选查询数量或游标不完整。');
  return { records, raw: delta, total: result.total as number, hasMore: result.has_more as boolean, nextCursor: result.next_cursor as string };
}
