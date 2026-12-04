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
        PendingIntent open = PendingIntent.getActivity(getContext(), 0, launch, PendingIntent.FLAG_IMMUTABLE);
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
