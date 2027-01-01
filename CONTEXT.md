# Context glossary

Short working definitions used across the easyPLAY UI and API.

## Catalog rail
A horizontally scrolling row of title cards on a hub screen (Home, Kids, Movies,
TV, Anime). Each rail has its own source query (`type` + `extra`) and pages
independently: when the end of the row approaches, the next raw page is fetched
with the same query and a larger `skip`. A rail never repeats a page that was
already consumed, even when a filter (for example Kids safety) removed every
item on that page. The rail's "More" button opens the same query as a full grid
at `/list`.

## Source vs stream
- **Source / site**: a provider page that can lead to a playable stream for a
  title (for example a streaming site listed in the sites directory, or a
  Stremio/Nuvio addon). Sources are what the "Watch on" section lists and what
  the user can favourite, reorder or mirror.
- **Stream**: a concrete playable media URL (HLS, DASH, MP4, magnet) returned by
  racing the selected sources or addons. Streams are ranked by quality and
  latency and then handed to the player.

Automatic playback chooses the best playable quality first (4K/1080p before a
favourite 480p provider). Choosing a source card manually still starts with
that source.

## Catalog page cursor
The `skip` value sent to `/api/catalog/<type>/list` is a raw offset into the
unfiltered source list. UI code must advance it by the number of raw items
returned, never by the number of items visible after filtering.
