package org.browsergrpc.direct;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.text.*;
import android.view.*;
import android.widget.*;
import java.io.*;
import java.nio.file.Files;

public class Main extends Activity {
    static { System.loadLibrary("direct"); }
    private native String menu();
    private native void call(String invite,String stun,String token,String path,String input,String turn);
    private LinearLayout form;
    private TextView status;
    private Button start,share;
    private String reply;
    private volatile boolean busy;

    private <T extends View> T add(T v) {
        form.addView(v,new LinearLayout.LayoutParams(-1,-2));
        return v;
    }
    private EditText field(String label,boolean secret) {
        EditText v=add(new EditText(this));
        v.setHint(label);
        v.setSaveEnabled(false);
        v.setInputType(InputType.TYPE_CLASS_TEXT | (secret?InputType.TYPE_TEXT_VARIATION_PASSWORD:
            InputType.TYPE_TEXT_FLAG_MULTI_LINE|InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS));
        return v;
    }

    @Override public void onCreate(Bundle saved) {
        super.onCreate(saved);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        ScrollView scroll=new ScrollView(this);
        form=new LinearLayout(this);
        form.setOrientation(LinearLayout.VERTICAL);
        int pad=(int)(20*getResources().getDisplayMetrics().density);
        form.setPadding(pad,pad*2,pad,pad*2);
        scroll.addView(form);
        setContentView(scroll);
        status=add(new TextView(this));
        status.setTextIsSelectable(true);
        if (Build.CI) {
            status.setText("Local RPC test");
            new Thread(this::fixtures).start();
            return;
        }
        status.setText("Direct RPC · Verify the sender, address and fingerprint before connecting.");
        EditText code=field("Paste a grpc-dc://dial/ invitation",false);
        Uri uri=getIntent().getData();
        if(uri!=null && "grpc-dc".equals(uri.getScheme()) && "dial".equals(uri.getHost())
                && uri.getQuery()==null && uri.getFragment()==null && uri.toString().length()<=190)
            code.setText(uri.toString().replace("%5B","[").replace("%5D","]"));
        EditText token=field("Optional access token",true);
        code.addTextChangedListener(new TextWatcher() {
            public void afterTextChanged(Editable s) {token.setText("");}
            public void beforeTextChanged(CharSequence s,int a,int b,int c) {}
            public void onTextChanged(CharSequence s,int a,int b,int c) {}
        });
        Spinner picker=add(new Spinner(this));
        String methods=menu();
        boolean echo=true;
        for(String name:new String[]{"Unary","ServerStream","ClientStream","Bidi"})
            echo &= ("\n"+methods+"\n").contains("\n/echo.Echo/"+name+"\n");
        if(echo) methods="Echo check (four calls)\n"+methods;
        picker.setAdapter(new ArrayAdapter<>(this,android.R.layout.simple_spinner_dropdown_item,methods.split("\n")));
        EditText body=field("Protobuf base64, one message per line. Use . for empty.",false);
        CheckBox two=add(new CheckBox(this));
        two.setText("Allow return code via Google and Cloudflare STUN after direct attempts");
        CheckBox relay=add(new CheckBox(this));
        relay.setText("Allow a trusted TURN relay as the last resort");
        EditText address=field("TURN UDP host:port",false);
        EditText user=field("TURN username",false);
        EditText pass=field("TURN password",true);
        for(View v:new View[]{address,user,pass}) v.setVisibility(View.GONE);
        relay.setOnCheckedChangeListener((v,on)->{
            for(View f:new View[]{address,user,pass}) f.setVisibility(on?View.VISIBLE:View.GONE);
        });
        start=add(new Button(this));
        start.setText("Connect and run");
        share=add(new Button(this));
        share.setText("Share return code");
        share.setVisibility(View.GONE);
        share.setOnClickListener(v->{
            if(reply!=null) startActivity(Intent.createChooser(new Intent(Intent.ACTION_SEND)
                .setType("text/plain").putExtra(Intent.EXTRA_TEXT,reply),"Share privately"));
        });
        start.setOnClickListener(v->{
            if(busy) return;
            String invite=code.getText().toString().trim();
            String servers=two.isChecked()?"auto:stun.l.google.com:19302,stun.cloudflare.com:3478":"";
            String auth=token.getText().toString();
            String selected=picker.getSelectedItem().toString();
            String path=selected.startsWith("/")?selected:"";
            String messages=body.getText().toString();
            String turn=relay.isChecked()?address.getText()+"\n"+user.getText()+"\n"+pass.getText():"";
            token.setText("");
            pass.setText("");
            busy=true;
            status.setText("Connecting…");
            for(int i=0;i<form.getChildCount();i++) form.getChildAt(i).setEnabled(false);
            new Thread(()->call(invite,servers,auth,path,messages,turn)).start();
        });
    }

    private void receive(int kind,String text) {
        if(Build.CI) {
            try {
                File tmp=new File(getFilesDir(),"pending");
                Files.write(tmp.toPath(),(kind==0?text:kind==1?"ok":"failed "+text).getBytes());
                if(!tmp.renameTo(new File(getFilesDir(),kind==0?"reply":"result"))) throw new IOException();
                if(kind!=0) busy=false;
            } catch(IOException e) { throw new IllegalStateException("Fixture write failed"); }
            return;
        }
        runOnUiThread(()->{
            if(isDestroyed()) return;
            reply=kind==0?text:null;
            share.setEnabled(true);
            share.setVisibility(reply==null?View.GONE:View.VISIBLE);
            status.setText(kind==0?"Send the reply now. The window lasts up to 120 seconds.":text);
            if(kind!=0) {
                busy=false;
                for(int i=0;i<form.getChildCount();i++) form.getChildAt(i).setEnabled(true);
            }
        });
    }

    // Only the separate, debuggable CI application reads sandbox fixtures.
    private void fixtures() {
        File request=new File(getFilesDir(),"request");
        try {
            while(!isDestroyed()) {
                Thread.sleep(60);
                if(busy || !request.exists()) continue;
                String[] line=new String(Files.readAllBytes(request.toPath())).trim().split(" ",2);
                if(!request.delete()) throw new IOException();
                busy=true;
                call(line[0],line[1],"","","","");
            }
        } catch(Exception e) { throw new IllegalStateException("Fixture failed"); }
    }
}
