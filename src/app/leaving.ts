/**
 * Whether a reload or a navigation away has begun, until the page shows again from the back/forward cache.
 * As a navigation begins, WebKit stops the page's loads, fetches and `import()` alike, and until the next page
 * replaces this one it refuses to start any load but a `keepalive` fetch.
 * A load that fails then is the page going away, not a broken connection, so the page being left must not say it
 * could not load: the next page loads it again.
 * `beforeunload` is the last the page hears before WebKit stops its loads.
 * A navigation stopped before it replaces the page leaves the flag set until the next `pageshow`.
 */
let leaving = false;
// The unit tests import the modules that read this in Node, which has no window.
if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', () => {
    leaving = true;
  });
  window.addEventListener('pageshow', () => {
    leaving = false;
  });
}

export function pageLeaving(): boolean {
  return leaving;
}
