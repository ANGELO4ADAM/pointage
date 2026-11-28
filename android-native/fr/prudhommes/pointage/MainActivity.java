package fr.prudhommes.pointage;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(PointageRemindersPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
