package fr.prudhommes.pointage;

import android.Manifest;
import android.os.Build;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

@CapacitorPlugin(
    name = "PointageReminders",
    permissions = {
        @Permission(
            alias = "notifications",
            strings = { Manifest.permission.POST_NOTIFICATIONS }
        )
    }
)
public class PointageRemindersPlugin extends Plugin {

    @PluginMethod
    public void checkPermission(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("granted", ReminderReceiver.hasNotificationPermission(getContext()));
        call.resolve(ret);
    }

    @PluginMethod
    public void requestPermission(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
            ReminderReceiver.hasNotificationPermission(getContext())) {
            JSObject ret = new JSObject();
            ret.put("granted", true);
            call.resolve(ret);
            return;
        }
        requestPermissionForAlias("notifications", call, "notificationsPermsCallback");
    }

    @PermissionCallback
    private void notificationsPermsCallback(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("granted", ReminderReceiver.hasNotificationPermission(getContext()));
        call.resolve(ret);
    }

    @PluginMethod
    public void scheduleReminders(PluginCall call) {
        JSArray items = call.getArray("items");
        int count = ReminderReceiver.saveAndScheduleAll(getContext(), items);
        JSObject ret = new JSObject();
        ret.put("ok", true);
        ret.put("count", count);
        call.resolve(ret);
    }

    @PluginMethod
    public void cancelAll(PluginCall call) {
        ReminderReceiver.cancelAllAlarms(getContext());
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }

    @PluginMethod
    public void sendTestNotification(PluginCall call) {
        String title = call.getString("title", "Pointage Prud'hommes");
        String body = call.getString("body", "Notification de test active !");
        ReminderReceiver.showNotification(getContext(), 1099, title, body);
        JSObject ret = new JSObject();
        ret.put("ok", true);
        call.resolve(ret);
    }
}
