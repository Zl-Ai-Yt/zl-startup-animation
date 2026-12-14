// 收尾动画：收拢曲线与合成层动画的共用状态
function createClosing(services) {
  const { duration, scene, shutter, smooth } = services.setup;
  const { collapseStart } = services.motion;
  const transitionEase = 'cubic-bezier(0.3333333333333333,0,0.6666666666666666,1)';
  // Preserve max(.001,1-smooth(t)) exactly: reach the original clamp point
  // on the same cubic, then hold .001 for the final fraction of the collapse.
  let clampLow = 0,
    clampHigh = 1;
  for (let i = 0; i < 40; i++) {
    const middle = (clampLow + clampHigh) / 2;
    if (smooth(middle) < 0.999) clampLow = middle;
    else clampHigh = middle;
  }
  const collapseClamp = (clampLow + clampHigh) / 2;
  const collapseEase = `cubic-bezier(0.3333333333333333,0,0.6666666666666666,${(collapseClamp * collapseClamp) / 0.999})`;
  const closingFrames = [
    { offset: 0, transform: 'scaleY(1)', opacity: 1 },
    { offset: collapseStart / (duration / 1000), transform: 'scaleY(1)', opacity: 1, easing: collapseEase },
    { offset: (collapseStart + 0.3 * collapseClamp) / (duration / 1000), transform: 'scaleY(0.001)', opacity: 1 },
    { offset: 6.22 / (duration / 1000), transform: 'scaleY(0.001)', opacity: 1 },
    { offset: 6.22 / (duration / 1000), transform: 'scaleY(0.001)', opacity: 0 },
    { offset: 1, transform: 'scaleY(0.001)', opacity: 0 }
  ];
  const closingOptions = { duration, fill: 'both' };
  const closingAnimations = [];
  if (typeof scene.animate === 'function') {
    closingAnimations.push(scene.animate(closingFrames, closingOptions));
    closingAnimations.push(
      shutter.animate(
        [
          { offset: 0, opacity: 0 },
          { offset: 6.07 / (duration / 1000), opacity: 0, easing: transitionEase },
          { offset: 6.22 / (duration / 1000), opacity: 1 },
          { offset: 6.88 / (duration / 1000), opacity: 1, easing: transitionEase },
          { offset: 1, opacity: 0 }
        ],
        closingOptions
      )
    );
    closingAnimations.push(
      shutter.animate(
        [
          { offset: 0, transform: 'scaleX(1)' },
          { offset: 6.57 / (duration / 1000), transform: 'scaleX(1)', easing: transitionEase },
          { offset: 1, transform: 'scaleX(0)' }
        ],
        closingOptions
      )
    );
    for (const animation of closingAnimations) {
      animation.pause();
      animation.currentTime = 0;
    }
  }
  // Colour, shade, HUD, progress bar, subtitle, light sweep and particles run on the
  // compositor with the same timeline, so a long task in the host page (ChatGPT builds
  // its interface during this part of the opening) cannot freeze or skip them.
  // Every smooth() ramp equals cubic-bezier(1/3,0,2/3,1) over the same interval; only
  // the sweep's sine glow and the particle drift are sampled, finely enough that the
  // difference stays far below one 8-bit colour step and 0.01 px.
  const phaseAnimations = [];
  let phaseComposited = false,
    artComposited = false,
    hudComposited = false;
  return {
    transitionEase,
    closingAnimations,
    phaseAnimations,
    get phaseComposited() {
      return phaseComposited;
    },
    set phaseComposited(value) {
      phaseComposited = value;
    },
    get artComposited() {
      return artComposited;
    },
    set artComposited(value) {
      artComposited = value;
    },
    get hudComposited() {
      return hudComposited;
    },
    set hudComposited(value) {
      hudComposited = value;
    }
  };
}
