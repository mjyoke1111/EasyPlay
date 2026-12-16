package app.easyplay.mobile;

import static org.junit.Assert.*;

import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.json.JSONObject;
import org.junit.Test;

public class NativeCastTest {

  @Test
  public void parseCastFriendlyNamePrefersFnThenMdThenServiceName() {
    Map<String, byte[]> attrs = new LinkedHashMap<>();
    attrs.put("fn", "Living Room TV".getBytes(StandardCharsets.UTF_8));
    attrs.put("md", "Chromecast Ultra".getBytes(StandardCharsets.UTF_8));
    assertEquals("Living Room TV", NativeCast.parseCastFriendlyName(attrs, "Chromecast-1234"));

    attrs.remove("fn");
    assertEquals("Chromecast Ultra", NativeCast.parseCastFriendlyName(attrs, "Chromecast-1234"));

    attrs.clear();
    assertEquals("Chromecast-1234", NativeCast.parseCastFriendlyName(attrs, "Chromecast-1234"));
    assertEquals("Chromecast", NativeCast.parseCastFriendlyName(null, "   "));
  }

  @Test
  public void buildChromecastDeviceNormalizesPortAndRejectsBlankHost() {
    assertNull(NativeCast.buildChromecastDevice(null, 8009, "TV"));
    assertNull(NativeCast.buildChromecastDevice("   ", 8009, "TV"));

    JSONObject std = NativeCast.buildChromecastDevice("192.168.1.50:8008", 0, "Bedroom TV");
    assertNotNull(std);
    assertEquals("192.168.1.50", std.optString("id"));
    assertEquals("chromecast", std.optString("kind"));
    assertEquals("Bedroom TV", std.optString("name"));
    assertEquals("192.168.1.50", std.optString("host"));
    assertEquals(8009, std.optInt("port"));

    JSONObject group = NativeCast.buildChromecastDevice("192.168.1.50", 32145, "All Speakers");
    assertNotNull(group);
    assertEquals("192.168.1.50:32145", group.optString("id"));
    assertEquals(32145, group.optInt("port"));
  }

  @Test
  public void mergeDiscoveredDevicesDeduplicatesMdnsAndSsdpWhileKeepingDlnaAndGroups() throws Exception {
    JSONObject mdnsTv = NativeCast.buildChromecastDevice("192.168.1.50", 8009, "Living Room TV");
    JSONObject mdnsGroup = NativeCast.buildChromecastDevice("192.168.1.50", 42100, "Home Group");

    JSONObject ssdpTvGeneric = new JSONObject()
        .put("id", "192.168.1.50")
        .put("kind", "chromecast")
        .put("name", "Chromecast")
        .put("host", "192.168.1.50");
    JSONObject ssdpTv2Generic = NativeCast.buildChromecastDevice("192.168.1.60", 8009, "Chromecast");
    JSONObject mdnsTv2Generic = NativeCast.buildChromecastDevice("192.168.1.60", 8009, "");
    JSONObject ssdpTv2Named = new JSONObject()
        .put("id", "192.168.1.60")
        .put("kind", "chromecast")
        .put("name", "Kitchen Display")
        .put("host", "192.168.1.60");
    JSONObject dlna1 = new JSONObject()
        .put("id", "http://192.168.1.50:1234/AVTransport")
        .put("kind", "dlna")
        .put("name", "Living Room DLNA")
        .put("host", "192.168.1.50")
        .put("controlUrl", "http://192.168.1.50:1234/AVTransport");
    JSONObject dlna1Dup = new JSONObject(dlna1.toString());

    List<JSONObject> merged = NativeCast.mergeDiscoveredDevices(
        Arrays.asList(mdnsTv, mdnsGroup, mdnsTv2Generic),
        Arrays.asList(ssdpTvGeneric, ssdpTv2Generic, ssdpTv2Named, dlna1, dlna1Dup));

    // Expected unique entries:
    // 1) cc 192.168.1.50 (port 8009, "Living Room TV")
    // 2) cc group 192.168.1.50:42100 ("Home Group")
    // 3) cc 192.168.1.60 (upgraded from generic to "Kitchen Display")
    // 4) dlna http://192.168.1.50:1234/AVTransport
    assertEquals(4, merged.size());
    assertEquals("Living Room TV", merged.get(0).optString("name"));
    assertEquals(8009, merged.get(0).optInt("port"));
    assertEquals("Home Group", merged.get(1).optString("name"));
    assertEquals(42100, merged.get(1).optInt("port"));
    assertEquals("Kitchen Display", merged.get(2).optString("name"));
    assertEquals("dlna", merged.get(3).optString("kind"));

    assertTrue(NativeCast.mergeDiscoveredDevices(Collections.emptyList(), null).isEmpty());
  }
}
