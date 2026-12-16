package app.easyplay.mobile;

import static org.junit.Assert.*;

import android.webkit.PermissionRequest;
import androidx.media3.common.util.UnstableApi;
import java.util.Arrays;
import java.util.Collections;
import org.junit.Test;

@UnstableApi
public class WatchPartyAudioFocusTest {

  @Test
  public void shouldHandleAudioFocusDisablesFocusStealingDuringVoiceChat() {
    assertTrue(NativeExoPlayer.shouldHandleAudioFocus(false));
    assertFalse(NativeExoPlayer.shouldHandleAudioFocus(true));
  }

  @Test
  public void setVoiceChatTogglesStateSafelyWithoutAttachedActivity() {
    NativeExoPlayer player = new NativeExoPlayer(null, null);
    assertFalse(player.isVoiceChatActive());
    player.setVoiceChat(true);
    assertTrue(player.isVoiceChatActive());
    player.setVoiceChat(false);
    assertFalse(player.isVoiceChatActive());
  }

  @Test
  public void isTrustedAppOriginAllowsLocalAppSchemesAndRejectsForeignOrigins() {
    assertTrue(MainActivity.isTrustedAppOrigin("http", "localhost"));
    assertTrue(MainActivity.isTrustedAppOrigin("https", "127.0.0.1"));
    assertTrue(MainActivity.isTrustedAppOrigin("CAPACITOR", "LOCALHOST"));

    assertFalse(MainActivity.isTrustedAppOrigin("https", "evil.com"));
    assertFalse(MainActivity.isTrustedAppOrigin("http", "localhost.evil.com"));
    assertFalse(MainActivity.isTrustedAppOrigin("file", "localhost"));
    assertFalse(MainActivity.isTrustedAppOrigin("javascript", "127.0.0.1"));
    assertFalse(MainActivity.isTrustedAppOrigin(null, "localhost"));
    assertFalse(MainActivity.isTrustedAppOrigin("https", null));
    assertFalse(MainActivity.isTrustedAppOrigin(null));
  }

  @Test
  public void resolveGrantedMediaResourcesFiltersByGrantedAndroidPermissions() {
    String[] both = new String[] {
        PermissionRequest.RESOURCE_AUDIO_CAPTURE,
        PermissionRequest.RESOURCE_VIDEO_CAPTURE
    };
    assertEquals(
        Arrays.asList(PermissionRequest.RESOURCE_AUDIO_CAPTURE, PermissionRequest.RESOURCE_VIDEO_CAPTURE),
        MainActivity.resolveGrantedMediaResources(both, true, true));
    assertEquals(
        Collections.singletonList(PermissionRequest.RESOURCE_AUDIO_CAPTURE),
        MainActivity.resolveGrantedMediaResources(both, false, true));
    assertEquals(
        Collections.singletonList(PermissionRequest.RESOURCE_VIDEO_CAPTURE),
        MainActivity.resolveGrantedMediaResources(both, true, false));
    assertTrue(MainActivity.resolveGrantedMediaResources(both, false, false).isEmpty());
    assertTrue(MainActivity.resolveGrantedMediaResources(null, true, true).isEmpty());
    assertTrue(MainActivity.resolveGrantedMediaResources(
        new String[] { PermissionRequest.RESOURCE_MIDI_SYSEX }, true, true).isEmpty());
  }
}
