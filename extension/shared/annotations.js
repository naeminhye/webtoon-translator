/* Shared annotation identity. Legacy keys remain readable until storage migration. */
(function (global) {
  function annotationKey(annotation) {
    return annotation.id || `${annotation.imageHash}::${annotation.bbox.x.toFixed(1)}::${annotation.bbox.y.toFixed(1)}`;
  }
  function validateAnnotation(annotation) {
    if (!annotation || typeof annotation.imageHash !== 'string' || !annotation.imageHash ||
        typeof annotation.translatedText !== 'string' || !annotation.translatedText.trim() ||
        !['vi', 'en'].includes(annotation.language || 'vi')) throw new Error('Invalid annotation');
    const b = annotation.bbox;
    if (!b || !['x', 'y', 'w', 'h'].every(k => Number.isFinite(b[k])) ||
        b.w <= 0 || b.h <= 0 || b.w > 200 || b.h > 300 ||
        b.x < -100 || b.x > 200 || b.y < -100 || b.y > 200) throw new Error('Invalid annotation bounds');
    if (annotation.id != null && !/^[a-zA-Z0-9_-]{1,100}$/.test(annotation.id)) throw new Error('Invalid annotation ID');
    return annotation;
  }
  global.WT_Annotations = { key: annotationKey, validate: validateAnnotation };
})(typeof window !== 'undefined' ? window : self);
