// 本机 API 的公开错误边界。
export function fail(message, status = 400, code = 'INVALID_REQUEST') {
  throw Object.assign(new Error(message), { status, code, expose: true });
}
export function publicError(error) {
  if (error.expose) return { status: error.status || 400, error: error.message, code: error.code || 'INVALID_REQUEST' };
  if (error.code === 'ENOENT')
    return { status: 404, error: '素材文件不存在或已移动，请重新导入。', code: 'FILE_NOT_FOUND' };
  if (['ENOSPC', 'EDQUOT'].includes(error.code))
    return { status: 507, error: '磁盘空间不足，素材未保存。请腾出空间后重试。', code: 'DISK_FULL' };
  if (['EACCES', 'EPERM', 'EROFS', 'EBUSY'].includes(error.code))
    return { status: 503, error: '素材文件正被占用或无法写入，请稍后重试。', code: 'FILE_UNAVAILABLE' };
  if (error.code === 'ECONNRESET' || error.name === 'AbortError')
    return { status: 400, error: '传输已中断，请重新导入。', code: 'REQUEST_INTERRUPTED' };
  return {
    status: 500,
    error: '操作未完成，请刷新页面后重试；仍失败时重新打开“修改图片配置”。',
    code: 'INTERNAL_ERROR'
  };
}
