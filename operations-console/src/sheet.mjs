const quote = value => '"' + String(value).replaceAll('"', '""') + '"';
const heading = p => p.name + (p.inputFormat === 'choice' ? '（优/中/差）' : p.unit ? '（' + ({cm:'厘米',kg:'公斤',s:'秒',ml:'毫升',count:'次'}[p.unit] || p.unit) + '）' : '');

export function sheetTemplate(batchId, students, projects) {
  const rows = [['学员编号', '学员姓名', '批次编号', ...projects.map(heading)],
    ...students.map(s => ['ID-' + s.studentId, s.studentName, batchId, ...projects.map(() => '')])];
  return '\uFEFF' + rows.map(row => row.map(quote).join(',')).join('\r\n');
}

function readCells(line, sep) {
  const cells = [];
  let value = '', quoted = false;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '"') {
      if (quoted && line[i+1] === '"') { value += '"'; i++; }
      else quoted = !quoted;
    } else if (!quoted && line[i] === sep) { cells.push(value.trim()); value = ''; }
    else value += line[i];
  }
  if (quoted) throw new Error('引号不完整，请使用下载的模板');
  return [...cells, value.trim()];
}

export function readSheet(text, batchId, students, projects) {
  const lines = text.replace(/^\uFEFF/, '').trimEnd().split(/\r\n|\n|\r/);
  const sep = lines[0].includes('\t') ? '\t' : ',';
  const headers = readCells(lines[0], sep);
  const expected = ['学员编号','学员姓名','批次编号', ...projects.map(heading)];
  if (headers.length !== expected.length || headers.some((h,i) => h !== expected[i])) throw new Error('表头与本批次不一致，请下载本批次模板');
  const roster = new Map(students.map(s => ['ID-' + s.studentId, s]));
  const seen = new Set(), entries = [];
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    const [id, name, batch, ...values] = readCells(lines[i], sep);
    const student = roster.get(id);
    if (!student || student.studentName !== name || batch !== batchId) throw new Error('第 ' + (i+1) + ' 行学员编号、姓名或批次不匹配');
    if (seen.has(id) || values.length > projects.length) throw new Error('第 ' + (i+1) + ' 行重复或超出模板列数');
    seen.add(id);
    values.forEach((score,j) => {
      if (score) entries.push({row:i+1, studentId:student.studentId, projectId:projects[j].code, score});
    });
  }
  return entries;
}
