package app.easyplay.mobile;

import static org.junit.Assert.*;

import java.io.IOException;
import java.util.List;
import org.junit.Test;

public class NativeDownloaderTest {

  @Test
  public void parseHlsPlaylistPrependsExtXMapInitSegmentAndDetectsFmp4() throws Exception {
    String manifest = "#EXTM3U\n"
        + "#EXT-X-VERSION:7\n"
        + "#EXT-X-TARGETDURATION:6\n"
        + "#EXT-X-MEDIA-SEQUENCE:10\n"
        + "#EXT-X-MAP:URI=\"init/header.mp4\"\n"
        + "#EXTINF:6.0,\n"
        + "seg10.m4s\n"
        + "#EXTINF:6.0,\n"
        + "seg11.m4s\n"
        + "#EXT-X-ENDLIST\n";

    NativeDownloader.ParsedHlsPlaylist parsed =
        NativeDownloader.parseHlsPlaylist(manifest, "https://cdn.example.com/vod/1080p/index.m3u8");

    assertTrue("Expected fMP4 playlist detection for #EXT-X-MAP", parsed.isFmp4);
    List<NativeDownloader.HlsSegment> segs = parsed.segments;
    assertEquals(3, segs.size());

    NativeDownloader.HlsSegment init = segs.get(0);
    assertTrue(init.isInit);
    assertEquals("https://cdn.example.com/vod/1080p/init/header.mp4", init.url);
    assertNull(init.byteRange);
    assertNull(init.keyUrl);

    NativeDownloader.HlsSegment firstMedia = segs.get(1);
    assertFalse(firstMedia.isInit);
    assertEquals("https://cdn.example.com/vod/1080p/seg10.m4s", firstMedia.url);
    assertEquals("EXT-X-MAP must not advance media sequence", 10, firstMedia.seq);

    NativeDownloader.HlsSegment secondMedia = segs.get(2);
    assertFalse(secondMedia.isInit);
    assertEquals("https://cdn.example.com/vod/1080p/seg11.m4s", secondMedia.url);
    assertEquals(11, secondMedia.seq);

    assertEquals("/downloads/Movie.EasyPlay.mp4",
        NativeDownloader.hlsOutputPathForPlaylist("/downloads/Movie.EasyPlay.ts", parsed.isFmp4));
  }

  @Test
  public void parseHlsPlaylistParsesExtXMapByteRange() throws Exception {
    String manifest = "#EXTM3U\n"
        + "#EXT-X-VERSION:7\n"
        + "#EXT-X-MAP:URI=\"stream.mp4\",BYTERANGE=\"720@0\"\n"
        + "#EXTINF:4.0,\n"
        + "chunk0.m4s\n"
        + "#EXT-X-ENDLIST\n";

    NativeDownloader.ParsedHlsPlaylist parsed =
        NativeDownloader.parseHlsPlaylist(manifest, "https://cdn.example.com/fmp4/playlist.m3u8");

    assertTrue(parsed.isFmp4);
    assertEquals(2, parsed.segments.size());
    assertTrue(parsed.segments.get(0).isInit);
    assertEquals("https://cdn.example.com/fmp4/stream.mp4", parsed.segments.get(0).url);
    assertEquals("bytes=0-719", parsed.segments.get(0).byteRange);
  }

  @Test
  public void parseHlsPlaylistKeepsTsForMpegTsHandlesAes128AndRejectsDrm() throws Exception {
    String tsManifest = "#EXTM3U\n"
        + "#EXT-X-VERSION:3\n"
        + "#EXT-X-MEDIA-SEQUENCE:5\n"
        + "#EXT-X-KEY:METHOD=AES-128,URI=\"key.bin\",IV=0x00000000000000000000000000000005\n"
        + "#EXTINF:6.0,\n"
        + "seg5.ts\n"
        + "#EXT-X-ENDLIST\n";

    NativeDownloader.ParsedHlsPlaylist parsed =
        NativeDownloader.parseHlsPlaylist(tsManifest, "https://cdn.example.com/ts/index.m3u8");

    assertFalse(parsed.isFmp4);
    assertEquals(1, parsed.segments.size());
    assertFalse(parsed.segments.get(0).isInit);
    assertEquals("https://cdn.example.com/ts/key.bin", parsed.segments.get(0).keyUrl);
    assertNotNull(parsed.segments.get(0).iv);
    assertEquals(5, parsed.segments.get(0).seq);
    assertEquals("/downloads/Show.EasyPlay.ts",
        NativeDownloader.hlsOutputPathForPlaylist("/downloads/Show.EasyPlay.ts", parsed.isFmp4));

    String drmManifest = "#EXTM3U\n"
        + "#EXT-X-KEY:METHOD=SAMPLE-AES,URI=\"skd://drm\"\n"
        + "#EXTINF:6.0,\n"
        + "seg0.ts\n"
        + "#EXT-X-ENDLIST\n";
    try {
      NativeDownloader.parseHlsPlaylist(drmManifest, "https://cdn.example.com/drm/index.m3u8");
      fail("Expected IOException for DRM-protected playlist");
    } catch (IOException expected) {
      assertTrue(expected.getMessage().contains("DRM"));
    }
  }
}
