package space.vacp.mobile;

import android.content.res.Configuration;
import android.os.Bundle;
import android.os.Build;
import android.os.SystemClock;
import android.view.MotionEvent;
import android.view.View;
import android.view.Window;
import android.widget.Toast;
import androidx.activity.OnBackPressedCallback;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    private long lastRootBack;
    private Toast backHint;
    private boolean checkingBack;
    private Boolean nightTheme;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(VacpMobileProbePlugin.class);
        registerPlugin(VacpWorkbenchPlugin.class);
        registerPlugin(VacpChatNotificationsPlugin.class);
        super.onCreate(savedInstanceState);
        setPasswordAutofill(false);
        WebBundle.restore(this);
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override public void handleOnBackPressed() {
                if (checkingBack) return;
                checkingBack = true;
                String script = "Boolean(document.querySelector('dialog[data-block-native-back][open]')) || ['popup','overlay','detail','list','page'].some(layer => " +
                    "!window.dispatchEvent(new Event('vacp-back-'+layer,{cancelable:true})))";
                getBridge().getWebView().evaluateJavascript(script, handled -> {
                    checkingBack = false;
                    if (!hasWindowFocus()) return;
                    if ("true".equals(handled)) resetBackHint();
                    else if (getBridge().getWebView().canGoBack()) {
                        // WebView 被相对链接（如文件下载）整体导航离开工作台后，页面里没有
                        // vacp-back-* 监听器；此时先退回上一页而不是提示退出。
                        resetBackHint();
                        getBridge().getWebView().goBack();
                    }
                    else handleRootBack();
                });
            }
        });
    }

    @Override public void onConfigurationChanged(Configuration config) {
        super.onConfigurationChanged(config);
        // Capacitor reapplies the device's system bar style on configuration changes.
        if (nightTheme != null) setWindowTheme(nightTheme);
    }

    @SuppressWarnings("deprecation")
    void setWindowTheme(boolean night) {
        nightTheme = night;
        Window window = getWindow();
        View decor = window.getDecorView();
        // Older WebViews place the safe area outside the web content, on the decor view.
        int canvas = night ? 0xff0c171d : 0xfff5f7fb;
        decor.setBackgroundColor(canvas);
        if (Build.VERSION.SDK_INT < 35) {
            window.setStatusBarColor(canvas);
            window.setNavigationBarColor(night ? 0xff132329 : 0xffffffff);
        }
        WindowInsetsControllerCompat bars = WindowCompat.getInsetsController(window, decor);
        bars.setAppearanceLightStatusBars(!night);
        bars.setAppearanceLightNavigationBars(!night);
    }

    void setPasswordAutofill(boolean enabled) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            getBridge().getWebView().setImportantForAutofill(
                enabled ? View.IMPORTANT_FOR_AUTOFILL_AUTO : View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS);
        }
    }

    private void handleRootBack() {
        long now = SystemClock.elapsedRealtime();
        if (lastRootBack != 0 && now - lastRootBack <= 2000) {
            resetBackHint();
            moveTaskToBack(true);
        } else {
            resetBackHint();
            lastRootBack = now;
            backHint = Toast.makeText(this, "再按一次返回键退出到桌面", Toast.LENGTH_SHORT);
            backHint.show();
        }
    }

    private void resetBackHint() {
        lastRootBack = 0;
        if (backHint != null) backHint.cancel();
        backHint = null;
    }

    @Override public boolean dispatchTouchEvent(MotionEvent event) {
        if (event.getActionMasked() == MotionEvent.ACTION_UP && lastRootBack != 0) resetBackHint();
        return super.dispatchTouchEvent(event);
    }

    @Override public void onPause() {
        resetBackHint();
        super.onPause();
    }
}
