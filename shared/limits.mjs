// @ts-check
/** 渲染尺寸只限制输出缓冲区。原始素材可以有更大的画布。
 * @param {number} width
 * @param {number} height
 */
export function validRenderSize(width, height) {
  return (
    Number.isInteger(width) &&
    Number.isInteger(height) &&
    width >= 16 &&
    height >= 16 &&
    width <= 8192 &&
    height <= 8192 &&
    width * height <= 16777216
  );
}
