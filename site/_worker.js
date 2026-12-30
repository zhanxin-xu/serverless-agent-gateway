// Pages redirects /x.html to /x; Google's ownership check wants the .html address itself, so this one path is answered here.
// _routes.json sends nothing else through the worker.
const FILE = 'google3e7d68699555e420.html'
export default {
  fetch: () => new Response(`google-site-verification: ${FILE}`, {
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'X-Robots-Tag': 'noindex', 'Cache-Control': 'public, max-age=0, must-revalidate' },
  }),
}
