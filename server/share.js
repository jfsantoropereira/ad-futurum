// Share pages for link unfurlers (Open Graph and Twitter cards).
// Browsers redirect straight into the hash route; crawlers read the meta tags.

const DESIGN_ID = /^[a-f0-9]{12}$/;

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function renderDesignSharePage({ id, name, owner, origin }) {
  const base = String(origin).replace(/\/+$/, '');
  const title = name || 'Ad Futurum';
  const description = owner ? `Design by ${owner}, on Ad Futurum` : 'Ad Futurum';
  const shareUrl = `${base}/d/${id}`;
  const imageUrl = `${base}/api/designs/${id}/preview.png?view=iso`;
  const target = `/#/factory/${id}`;

  const eTitle = escapeHtml(title);
  const eDesc = escapeHtml(description);
  const eShare = escapeHtml(shareUrl);
  const eImage = escapeHtml(imageUrl);
  const eTarget = escapeHtml(target);
  const jsTarget = JSON.stringify(target).replaceAll('<', '\\u003c');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${eTitle}</title>
<meta name="description" content="${eDesc}">
<link rel="canonical" href="${eShare}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Ad Futurum">
<meta property="og:url" content="${eShare}">
<meta property="og:title" content="${eTitle}">
<meta property="og:description" content="${eDesc}">
<meta property="og:image" content="${eImage}">
<meta property="og:image:type" content="image/png">
<meta property="og:image:width" content="640">
<meta property="og:image:height" content="480">
<meta property="og:image:alt" content="${eTitle}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${eTitle}">
<meta name="twitter:description" content="${eDesc}">
<meta name="twitter:image" content="${eImage}">
<meta name="twitter:image:alt" content="${eTitle}">
<meta http-equiv="refresh" content="0;url=${eTarget}">
<script>location.replace(${jsTarget});</script>
</head>
<body>
<p><a href="${eTarget}">${eTitle}</a></p>
</body>
</html>
`;
}

export function mountShare(app, { store, publicUrl, reads }) {
  // A share page is a design read like any other: the lookup and the parse for the name
  // are charged to the caller's read budget, so asking often is refused like any read.
  app.get('/d/:id', (req, res) => reads.run(req, () => {
    const { id } = req.params;
    const row = DESIGN_ID.test(id) ? store.design(id) : null;
    if (!row) return res.status(404).set('Cache-Control', 'no-store').type('text/plain').send('Not found');
    const html = renderDesignSharePage({ id: row.id, name: JSON.parse(row.json).name, owner: row.owner_name, origin: publicUrl() });
    res.set('Cache-Control', 'no-cache').type('html').send(html);
  }, 'design'));
}
