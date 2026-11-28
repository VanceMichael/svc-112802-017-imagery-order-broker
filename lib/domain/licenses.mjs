// 许可（授权）领域：
// - 每张照片引用一个基础许可；许可可以被“修订项目许可”收窄用途。
// - 修订只影响 affectedCaptures 列出的照片，且在 reportedAt 之后才生效。
// - 修订不会恢复旧的可领取状态：后续判断一律以当前有效许可为准。

export function buildLicenseIndex(licenses) {
  const base = new Map();
  const revisions = [];
  for (const record of licenses) {
    if (record.revises) {
      revisions.push(record);
    } else {
      base.set(record.id, record);
    }
  }
  revisions.sort((a, b) => parseMs(a.reportedAt) - parseMs(b.reportedAt));
  return { base, revisions };
}

function parseMs(value) {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    throw new TypeError('许可修订缺少有效 reportedAt：' + JSON.stringify(value));
  }
  return ms;
}

// 返回某张照片在 asOf 时刻的有效许可记录（可能是基础许可或最新已生效修订）。
export function effectiveLicense(capture, index, asOf) {
  const base = index.base.get(capture.license);
  if (!base) {
    return undefined;
  }
  const asOfMs = asOf.getTime();
  let current = base;
  for (const revision of index.revisions) {
    if (
      revision.revises === base.id &&
      revision.affectedCaptures.includes(capture.id) &&
      parseMs(revision.reportedAt) <= asOfMs
    ) {
      current = revision;
    }
  }
  return current;
}

export function licenseAllows(licenseRecord, project) {
  return Boolean(licenseRecord) && licenseRecord.allowedProjects.includes(project);
}
