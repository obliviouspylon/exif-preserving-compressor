// Whether this browser writes WebP through a canvas. Safari does not.
let answer = null;

export function webpEncodable() {
  if (answer === null) {
    try {
      const c = document.createElement('canvas');
      c.width = c.height = 1;
      answer = c.toDataURL('image/webp').startsWith('data:image/webp');
    } catch {
      answer = false;
    }
  }
  return answer;
}
