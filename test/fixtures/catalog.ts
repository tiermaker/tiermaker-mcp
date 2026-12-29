export const CATEGORIES_PAGE_HTML = `<!doctype html>
<html>
<head><title>Tier List Categories - TierMaker</title></head>
<body>
  <nav><a href="/categories/">Categories</a></nav>
  <div id="categories-list">
    <div class="list-item"><a href="/categories/video-games"><div class="cat-header">Video Games</div></a></div>
    <div class="list-item"><a href="/categories/anime-and-manga"><div class="cat-header">Anime &amp; Manga</div></a></div>
    <div class="list-item"><a href="/categories/food-and-drink"><div class="cat-header">Food and Drink</div></a></div>
    <div class="list-item"><a href="/categories/video-games/tier-lists/">Recent Video Games Tier Lists</a></div>
  </div>
</body>
</html>`

export const HOMEPAGE_HTML = `<!doctype html>
<html>
<head><title>TierMaker</title></head>
<body>
  <h3>Featured Categories (<a href="/categories/">See All Categories</a>)</h3>
  <div class="list-container" id="featured-categories">
    <div class="list-item"><a href="/categories/anime-and-manga"><div class="category-carousel-item"><div class="cat-header">Anime and Manga</div></div></a></div>
    <div class="list-item"><a href="/categories/video-games"><div class="category-carousel-item"><div class="cat-header">Video Games</div></div></a></div>
  </div>
  <div class="list-container" id="featured-templates">
    <div class="list-item"><a href="/create/pokemon-sets-15676930"><div class="image-count-container">128</div><div class="category-carousel-item"><img class="image lazy" data-src="/images/templates/pokemon-sets.png" /><div class="cat-header">Pokemon Card Sets</div></div></a></div>
  </div>
</body>
</html>`

export const SEARCH_HTML = `<!doctype html>
<html>
<body>
  <div id="category-page" class="narrow">
    <div class='list-item'><a href='/create'><div class='category-carousel-item'><div class='cat-header'>Create New Template</div></div></a></div>
    <div class='list-item'><a href='/create/pokemon-sets-15676930'><div class='image-count-container'>128</div><div class='category-carousel-item' style='background-image: url(/images/templates/pokemon-sets-15676930/cover.png)'><div class='cat-header'>EVERY POKEMON CARD SET</div></div></a></div>
    <div class='list-item'><a href='/create/pokemon-unite-17093910'><div class='image-count-container'>1,493</div><div class='category-carousel-item' style='background-image: url(https://tiermaker.com/images/media/hero_images/2024/pokemon-unite.png)'><div class='cat-header'>Pokemon Unite &amp; Co</div></div></a></div>
  </div>
  <div class="pagination"><a href="?q=pokemon&amp;page=2">Next</a></div>
</body>
</html>`

export const CATEGORY_HTML = `<!doctype html>
<html>
<body>
  <div class='list-item'><a href='/create/1000-video-games-15303565'><div class='image-count-container'>1,493</div><div class='category-carousel-item'><img class='image lazy' data-src='/images/templates/1000-video-games.png' /><div class='cat-header'>1000+ Video Games</div></div></a></div>
  <div class='list-item'><a href='/create/candy'><div class='image-count-container'>24</div><div class='category-carousel-item'><img class='image lazy' data-src='/images/templates/candy.jpg' /><div class='cat-header'>Candy</div></div></a></div>
</body>
</html>`

export const CREATE_MODERN_HTML = `<!doctype html>
<html>
<head>
  <title>Create a Pokemon Starters Tier List - TierMaker</title>
  <meta name="description" content="Rank the best starters across generations."/>
  <meta property="og:image" content="https://tiermaker.com/images/templates/pokemon-starters-99/cover.png">
</head>
<body>
  <div class="breadcrumbs"><a href="/categories/">Categories</a> &gt; <a href="/categories/pokemon">Pokemon</a></div>
  <h1>Pokemon Starters Tier List Maker</h1>
  <p>This template has 3 images.</p>
  <script>
    baseTierImagePath = "/images/template_images/2024/99/pokemon-starters-99";
    dateLastEdited = "2026-12-23 21:18:41";
  </script>
</body>
</html>`

export const CREATE_LEGACY_HTML = `<!doctype html>
<html>
<head>
  <title>Create a Candy Tier List - TierMaker</title>
  <meta property="og:description" content="Classic candy brands">
  <meta property="og:image" content="/images/templates/candy-cover.png">
</head>
<body>
  <a href="/categories/food-and-drink">Food and Drink</a>
  <h1>Candy Tier List Maker</h1>
  <script>var LastEdited = "2019-01-17";</script>
</body>
</html>`

export const CREATE_HUGE_HTML = `<!doctype html>
<html>
<head><title>Create a Huge Roster Tier List - TierMaker</title></head>
<body>
  <h1>Huge Roster Tier List Maker</h1>
  <script>
    baseTierImagePath = "/images/template_images/2025/huge-roster";
    dateLastEdited = "2026-11-01 10:00:00";
  </script>
</body>
</html>`

export const CHALLENGE_HTML = `<!DOCTYPE html>
<html lang="en-US">
<head><title>Just a moment...</title></head>
<body><script src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script></body>
</html>`

export const ROSTER_MODERN_JSON = [
  "/template_images/2024/99/pokemon-starters-99",
  "zzzzz-17000001_bulbasaur.png",
  "charmander-v2.webp",
  { id: 3, src: "squirtle_shiny.png", name: "Shiny Squirtle" },
]

export const ROSTER_LEGACY_JSON = [
  "candy",
  "06fbf809-5fd7-4368-9ce7-6829e02f952bjpeg",
  "reeses_peanut_butter_cups.png",
]

export const ROSTER_HUGE_JSON = [
  "/template_images/2025/huge-roster",
  ...Array.from({ length: 250 }, (_, idx) => `hero_${String(idx + 1).padStart(3, "0")}.png`),
]
