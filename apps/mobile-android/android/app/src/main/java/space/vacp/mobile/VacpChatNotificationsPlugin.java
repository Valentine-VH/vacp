package space.vacp.mobile;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Intent;
import android.os.Build;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.util.UUID;

@CapacitorPlugin(name = "VacpChatNotifications", permissions = {
    @Permission(alias = "notifications", strings = { Manifest.permission.POST_NOTIFICATIONS })
})
public class VacpChatNotificationsPlugin extends Plugin {
    private static final String OPEN = "space.vacp.mobile.OPEN_NOTIFICATION.";
    private static final String TOKEN = "[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}";

    @Override public void load() {
        openNotification(getActivity().getIntent());
    }

    @Override protected void handleOnNewIntent(Intent intent) {
        openNotification(intent);
    }

    private void openNotification(Intent intent) {
        String action = intent == null ? null : intent.getAction();
        if (action == null || !action.startsWith(OPEN)) return;
        String token = action.substring(OPEN.length());
        if (!token.matches(TOKEN)) return;
        // The initial intent also passes through handleOnNewIntent at launch.
        intent.setAction(null);
        JSObject event = new JSObject();
        event.put("token", token);
        notifyListeners("notificationOpen", event, true);
    }

    private NotificationManager manager() {
        return getContext().getSystemService(NotificationManager.class);
    }

    @PluginMethod public void enable(PluginCall call) {
        if (Build.VERSION.SDK_INT >= 33 && getPermissionState("notifications") != PermissionState.GRANTED) {
            requestPermissionForAlias("notifications", call, "notificationPermission");
        } else {
            notificationPermission(call);
        }
    }

    @PermissionCallback
    private void notificationPermission(PluginCall call) {
        JSObject result = new JSObject();
        result.put("allowed", manager().areNotificationsEnabled());
        call.resolve(result);
    }

    @PluginMethod public void show(PluginCall call) {
        String kind = call.getString("kind", "");
        String label;
        switch (kind) {
            case "chat": label = "Chat"; break;
            case "leader": label = "Team Leader"; break;
            case "member": label = "Team 成员"; break;
            default: call.reject("未知通知类型"); return;
        }
        NotificationManager manager = manager();
        if (!manager.areNotificationsEnabled()) {
            call.resolve();
            return;
        }
        String channel = "chat-completion-" + kind;
        manager.createNotificationChannel(new NotificationChannel(channel, label + "完成通知", NotificationManager.IMPORTANCE_DEFAULT));
        Intent launch = new Intent(getContext(), MainActivity.class);
        String token = call.getString("token", "");
        // Older clients send no token. Their generic launcher can be shared
        // by multiple alerts, so only unique destinations are one-shot.
        int flags = PendingIntent.FLAG_IMMUTABLE;
        if (token != null && token.matches(TOKEN)) {
            launch.setAction(OPEN + token);
            flags |= PendingIntent.FLAG_ONE_SHOT;
        }
        launch.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent open = PendingIntent.getActivity(getContext(), 0, launch, flags);
        Notification notification = new Notification.Builder(getContext(), channel)
            .setSmallIcon(android.R.drawable.stat_notify_chat)
            .setContentTitle(label + "已完成回复")
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .setContentIntent(open)
            .setAutoCancel(true)
            .build();
        manager.notify(UUID.randomUUID().toString(), 0, notification);
        call.resolve();
    }
}
