package com.andrianarivelo.reviewhunter;

import android.content.ContentResolver;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.provider.DocumentsContract;
import android.provider.DocumentsContract.Document;
import android.util.Base64;
import android.webkit.JavascriptInterface;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicReference;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Scoped storage only. Never accept a path, URI, or arbitrary file request from JavaScript. */
final class Device {
    private static final String MANIFEST = "ReviewHunter-web-v1.json.gz";
    private static final int EXPORT = 3, FOLDER = 4;
    private final MainActivity host;
    private final PairingStore pairing;
    private final ContentResolver resolver;
    private final ExecutorService copies = Executors.newSingleThreadExecutor();
    private final AtomicReference<String> sharedDOI = new AtomicReference<>("");
    private volatile Uri tree;
    private InputStream input;
    private OutputStream output;
    private String filename;
    private File stage;
    private volatile File pending;

    Device(MainActivity host) {
        this.host = host;
        pairing = new PairingStore(host);
        resolver = host.getContentResolver();
        File[] stale = host.getCacheDir().listFiles((dir, name) -> name.startsWith("rh-export-"));
        if (stale != null) for (File file : stale) file.delete();
    }

    // A share is a draft. Never navigate to an incoming URL or send anything to Crossref on receipt.
    void receiveShare(Intent intent) {
        if (!Intent.ACTION_SEND.equals(intent.getAction()) || !"text/plain".equals(intent.getType())) return;
        String text = intent.getStringExtra(Intent.EXTRA_TEXT);
        Matcher matcher = Pattern.compile("\\b10\\.[0-9]{4,9}/[^\\s<>?#]{1,512}").matcher(text == null ? "" : text);
        if (matcher.find()) sharedDOI.set(matcher.group());
        else host.message("Share a DOI or doi.org link to add a paper.");
    }

    @JavascriptInterface public String takeDOI() { return sharedDOI.getAndSet(""); }

    @JavascriptInterface public boolean systemDark() { return host.systemDark(); }
    @JavascriptInterface public void setDark(boolean dark) { host.runOnUiThread(() -> host.setDark(dark)); }

    @JavascriptInterface public String loadPairing() { return pairing.load(); }
    @JavascriptInterface public boolean savePairing(String code) { return pairing.save(code); }
    @JavascriptInterface public void forgetPairing() { pairing.forget(); }
    @JavascriptInterface public void notifyUser(String message) { host.message(message); }

    @JavascriptInterface public void chooseFolder() {
        host.runOnUiThread(() -> {
            try {
                host.startActivityForResult(new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE)
                        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION), FOLDER);
            } catch (RuntimeException e) { host.folderPicked(false); }
        });
    }

    @JavascriptInterface public void closeFolder() {
        closeFile();
        tree = null;
    }

    void picked(int code, Uri uri) {
        if (code == FOLDER) {
            tree = uri != null && DocumentsContract.isTreeUri(uri) ? uri : null;
            host.folderPicked(tree != null);
        } else if (code == EXPORT && pending != null) {
            File file = pending;
            pending = null;
            if (uri == null) file.delete();
            else copies.execute(() -> {
                try {
                    copy(file, uri);
                    host.message("File saved.");
                } catch (Exception e) { host.message("Could not save this file."); }
                finally { file.delete(); }
            });
        }
    }

    private void copy(File file, Uri destination) throws IOException {
        try (InputStream in = new FileInputStream(file);
             OutputStream out = resolver.openOutputStream(destination, "wt")) {
            if (out == null) throw new IOException();
            byte[] buf = new byte[65536];
            int count;
            while ((count = in.read(buf)) != -1) out.write(buf, 0, count);
        }
    }

    private static final class Entry {
        Uri uri;
        String version;
    }

    private Entry find(String name) throws IOException {
        Uri parent = tree;
        if (parent == null) throw new IOException();
        Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(parent, DocumentsContract.getTreeDocumentId(parent));
        String[] fields = {Document.COLUMN_DISPLAY_NAME, Document.COLUMN_DOCUMENT_ID,
                Document.COLUMN_LAST_MODIFIED, Document.COLUMN_SIZE};
        Entry result = null;
        try (Cursor cursor = resolver.query(children, fields, null, null, null)) {
            if (cursor == null) throw new IOException();
            while (cursor.moveToNext()) {
                if (!name.equals(cursor.getString(0))) continue;
                if (result != null) throw new IOException("Duplicate document");
                result = new Entry();
                result.uri = DocumentsContract.buildDocumentUriUsingTree(parent, cursor.getString(1));
                result.version = cursor.getLong(2) + ":" + cursor.getLong(3);
            }
        }
        return result;
    }

    @JavascriptInterface public String manifestVersion() {
        try {
            Entry entry = find(MANIFEST);
            return entry == null ? "" : entry.version;
        } catch (Exception e) { return ""; }
    }

    @JavascriptInterface public boolean openFile(String name) {
        if (input != null || !(MANIFEST.equals(name) || name.matches("[a-f0-9]{64}\\.pdf"))) return false;
        try {
            Entry entry = find(name);
            if (entry == null) return false;
            input = resolver.openInputStream(entry.uri);
            return input != null;
        } catch (Exception e) { return false; }
    }

    @JavascriptInterface public String readChunk() {
        if (input == null) return null;
        try {
            byte[] bytes = new byte[196608];
            int n = input.read(bytes);
            return n < 0 ? "" : Base64.encodeToString(bytes, 0, n, Base64.NO_WRAP);
        } catch (IOException e) { return null; }
    }

    @JavascriptInterface public void closeFile() {
        try { if (input != null) input.close(); } catch (IOException ignored) { }
        input = null;
    }

    @JavascriptInterface public boolean begin(String name, boolean inFolder) {
        if (output != null || pending != null || name == null) return false;
        if (inFolder) {
            if (tree == null || !name.matches("rh-edit-[a-f0-9]{32}\\.json")) return false;
        } else if (!name.matches("ReviewHunter-[a-zA-Z0-9_-]+\\.(pdf|json|csv|png)")) return false;
        try {
            filename = name;
            stage = File.createTempFile("rh-export-", ".bin", host.getCacheDir());
            output = new FileOutputStream(stage);
            return true;
        } catch (IOException e) { cancelWrite(); return false; }
    }

    @JavascriptInterface public boolean append(String data) {
        if (output == null || data == null || data.length() > 262144) return false;
        try {
            output.write(Base64.decode(data, Base64.NO_WRAP));
            return true;
        } catch (Exception e) { return false; }
    }

    @JavascriptInterface public void cancelWrite() {
        try { if (output != null) output.close(); } catch (IOException ignored) { }
        output = null;
        if (stage != null) stage.delete();
        stage = null;
    }

    @JavascriptInterface public boolean finish() {
        if (output == null) return false;
        try {
            output.close();
            output = null;
            if (filename.startsWith("rh-edit-")) {
                if (find(filename) != null) return false;
                Uri root = DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree));
                Uri file = DocumentsContract.createDocument(resolver, root, "application/json", filename);
                if (file == null) return false;
                copy(stage, file);
                return true;
            }
            String mime;
            if (filename.endsWith(".json")) mime = "application/json";
            else if (filename.endsWith(".csv")) mime = "text/csv";
            else if (filename.endsWith(".png")) mime = "image/png";
            else mime = "application/pdf";
            Intent save = new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                    .setType(mime).putExtra(Intent.EXTRA_TITLE, filename);
            pending = stage;
            stage = null;
            host.runOnUiThread(() -> {
                try { host.startActivityForResult(save, EXPORT); }
                catch (RuntimeException e) {
                    picked(EXPORT, null);
                    host.message("No file picker installed.");
                }
            });
            return true;
        } catch (Exception e) { return false; }
        finally { cancelWrite(); }
    }

    void close() {
        closeFolder();
        cancelWrite();
        if (pending != null) pending.delete();
        copies.shutdown();
    }
}
