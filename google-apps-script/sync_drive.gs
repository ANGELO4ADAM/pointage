/**
 * ==============================================================================
 * ☁️ PONT DE SYNCHRONISATION GOOGLE DRIVE GRATUIT (0 €/mois — SANS GOOGLE CLOUD)
 * ==============================================================================
 * À copier-coller sur https://script.google.com avec votre compte Gmail personnel.
 *
 * Étapes rapides :
 * 1. Ouvrez https://script.google.com ➔ votre projet "Pointage Drive Sync".
 * 2. Remplacez tout le contenu par ce fichier.
 * 3. Vérifiez SECRET_TOKEN ci-dessous (identique à votre APK).
 * 4. Cliquez sur "Déployer" ➔ "Gérer les déploiements" ➔ icône crayon ➔
 *    Version : "Nouvelle version" ➔ "Déployer" (l'URL ne change pas !).
 *
 * Pour nettoyer immédiatement d'anciens doublons sur Google Drive :
 *   - Dans l'éditeur script.google.com, sélectionnez la fonction
 *     "nettoyerDoublonsPhotosDrive" dans la barre du haut et cliquez sur "Exécuter"
 *   - OU lancez sur votre PC : ./.venv/bin/python3 sync_pc_drive.py --dedup-drive
 *   (Les copies en trop sont placées dans la Corbeille Drive — réversible 30 jours.)
 * ==============================================================================
 */

var SECRET_TOKEN = 'REMPLACER_PAR_VOTRE_CLE_SECRETE_GENEREE_DANS_L_APP';
var ROOT_FOLDER_NAME = 'POINTAGE_PRUDHOMMES';

function jsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function getOrCreateFolder(parent, name) {
  var it = parent.getFoldersByName(name);
  if (it.hasNext()) return it.next();
  return parent.createFolder(name);
}

function getRootStructure() {
  var root = getOrCreateFolder(DriveApp.getRootFolder(), ROOT_FOLDER_NAME);
  var photos = getOrCreateFolder(root, 'preuves_photos');
  var backups = getOrCreateFolder(root, 'backups_csv');
  return { root: root, photos: photos, backups: backups };
}

function writeOrUpdateTextFile(folder, filename, content, mimeType) {
  var it = folder.getFilesByName(filename);
  if (it.hasNext()) {
    var existing = it.next();
    existing.setContent(content);
    return existing;
  }
  return folder.createFile(filename, content, mimeType || MimeType.PLAIN_TEXT);
}

/**
 * Nettoie les doublons de MEME NOM EXACT dans /POINTAGE_PRUDHOMMES/preuves_photos/.
 * - Conserve toujours 1 exemplaire valide (taille maximale, puis date de création la plus ancienne).
 * - Place uniquement les copies superflues dans la Corbeille Drive (réversible 30 jours).
 * Peut être exécutée directement depuis l'éditeur Google Apps Script ou via l'action API.
 */
function nettoyerDoublonsPhotosDrive() {
  var dirs = getRootStructure();
  var byName = {};
  var totalAvant = 0;
  var it = dirs.photos.getFiles();
  while (it.hasNext()) {
    var f = it.next();
    totalAvant++;
    var name = f.getName();
    if (!byName[name]) byName[name] = [];
    byName[name].push(f);
  }

  var groupesDoublons = 0;
  var misEnCorbeille = 0;
  var nomsUniques = 0;

  for (var fname in byName) {
    if (!byName.hasOwnProperty(fname)) continue;
    nomsUniques++;
    var list = byName[fname];
    if (list.length <= 1) continue;

    groupesDoublons++;
    // Garder l'exemplaire le plus fiable : non vide (taille max), puis le plus ancien (horodatage Google d'origine)
    list.sort(function (a, b) {
      var sizeDiff = b.getSize() - a.getSize();
      if (sizeDiff !== 0) return sizeDiff;
      return a.getDateCreated().getTime() - b.getDateCreated().getTime();
    });

    for (var i = 1; i < list.length; i++) {
      list[i].setTrashed(true);
      misEnCorbeille++;
    }
  }

  var resume = {
    ok: true,
    totalAvant: totalAvant,
    nomsUniquesConserves: nomsUniques,
    groupesDoublonsNettoyes: groupesDoublons,
    doublonsMisEnCorbeille: misEnCorbeille,
    serverTimestamp: new Date().toISOString()
  };
  Logger.log(JSON.stringify(resume));
  return resume;
}

function doGet() {
  return jsonResponse({
    ok: true,
    service: 'Pointage Prudhommes Drive Sync v2 (Lock + Anti-Doublon)',
    serverTimestamp: new Date().toISOString()
  });
}

function doPost(e) {
  var lock = null;
  try {
    var body = JSON.parse(e.postData.contents || '{}');
    if (!body.token || body.token !== SECRET_TOKEN || SECRET_TOKEN.indexOf('REMPLACER') === 0) {
      return jsonResponse({ ok: false, error: 'Accès refusé : clé secrète invalide ou non configurée.' });
    }

    var action = body.action || '';
    var dirs = getRootStructure();
    var serverNow = new Date().toISOString();

    if (action === 'ping') {
      return jsonResponse({
        ok: true,
        message: 'Connexion Google Drive opérationnelle (anti-doublon actif).',
        folderName: ROOT_FOLDER_NAME,
        folderUrl: dirs.root.getUrl(),
        serverTimestamp: serverNow
      });
    }

    if (action === 'deduplicate_photos') {
      lock = LockService.getScriptLock();
      lock.waitLock(25000);
      return jsonResponse(nettoyerDoublonsPhotosDrive());
    }

    if (action === 'upload_photo') {
      var fname = String(body.filename || '').replace(/[^a-zA-Z0-9._-]/g, '_');
      if (!fname || !body.base64Data) {
        return jsonResponse({ ok: false, error: 'Nom de fichier ou données base64 manquants.' });
      }

      // Verrou serveur strict pour empêcher 2 envois simultanés de créer un doublon
      lock = LockService.getScriptLock();
      lock.waitLock(20000);

      var existingIt = dirs.photos.getFilesByName(fname);
      if (existingIt.hasNext()) {
        var fEx = existingIt.next();
        if (fEx.getSize() > 0) {
          return jsonResponse({
            ok: true,
            alreadyExists: true,
            fileId: fEx.getId(),
            serverTimestamp: serverNow
          });
        }
        // Remplacer un éventuel fichier vide corrompu
        fEx.setTrashed(true);
      }

      var decoded = Utilities.base64Decode(body.base64Data);
      var blob = Utilities.newBlob(decoded, body.mimeType || 'image/jpeg', fname);
      var created = dirs.photos.createFile(blob);
      if (body.sha256) {
        created.setDescription('SHA-256: ' + body.sha256 + ' | Scelle serveur Google: ' + serverNow);
      }
      return jsonResponse({
        ok: true,
        fileId: created.getId(),
        serverTimestamp: serverNow
      });
    }

    if (action === 'sync_registry') {
      var csvContent = String(body.csvContent || '');
      if (!csvContent) {
        return jsonResponse({ ok: false, error: 'Contenu pointage.csv vide.' });
      }
      lock = LockService.getScriptLock();
      lock.waitLock(20000);

      // Archive de sécurité horodatée si pointage.csv existait déjà
      var oldCsvIt = dirs.root.getFilesByName('pointage.csv');
      if (oldCsvIt.hasNext()) {
        var oldContent = oldCsvIt.next().getBlob().getDataAsString();
        if (oldContent !== csvContent) {
          var stamp = Utilities.formatDate(new Date(), 'Europe/Paris', 'yyyyMMdd_HHmmss');
          dirs.backups.createFile('pointage_' + stamp + '.csv', oldContent, MimeType.PLAIN_TEXT);
        }
      }

      writeOrUpdateTextFile(dirs.root, 'pointage.csv', csvContent, MimeType.PLAIN_TEXT);
      if (body.sha256Content) {
        writeOrUpdateTextFile(dirs.root, 'scellement_global.sha256', String(body.sha256Content), MimeType.PLAIN_TEXT);
      }
      if (body.certificatJson) {
        writeOrUpdateTextFile(dirs.root, 'certificat_scellement.json', String(body.certificatJson), 'application/json');
      }
      if (body.profilJson) {
        writeOrUpdateTextFile(dirs.root, 'profil_utilisateur.json', String(body.profilJson), 'application/json');
      }

      return jsonResponse({
        ok: true,
        hashGlobal: body.hashGlobal || '',
        folderUrl: dirs.root.getUrl(),
        serverTimestamp: serverNow
      });
    }

    if (action === 'restore_registry') {
      var csvIt = dirs.root.getFilesByName('pointage.csv');
      var csvText = csvIt.hasNext() ? csvIt.next().getBlob().getDataAsString() : '';
      var profIt = dirs.root.getFilesByName('profil_utilisateur.json');
      var profText = profIt.hasNext() ? profIt.next().getBlob().getDataAsString() : '';
      var photoFiles = [];
      var phIt = dirs.photos.getFiles();
      while (phIt.hasNext()) {
        var pf = phIt.next();
        photoFiles.push({
          id: pf.getId(),
          name: pf.getName(),
          size: pf.getSize(),
          updated: pf.getLastUpdated().toISOString()
        });
      }
      return jsonResponse({
        ok: true,
        csvContent: csvText,
        profilJson: profText,
        photoFiles: photoFiles,
        serverTimestamp: serverNow
      });
    }

    if (action === 'download_photo') {
      var fileId = String(body.fileId || '');
      if (!fileId) return jsonResponse({ ok: false, error: 'fileId manquant.' });
      var file = DriveApp.getFileById(fileId);
      var bytes = file.getBlob().getBytes();
      var b64 = Utilities.base64Encode(bytes);
      var desc = file.getDescription() || '';
      var mHash = desc.match(/SHA-256:\s*([a-f0-9]{64})/i);
      return jsonResponse({
        ok: true,
        name: file.getName(),
        mimeType: file.getMimeType(),
        sha256: mHash ? mHash[1] : '',
        base64Data: b64
      });
    }

    return jsonResponse({ ok: false, error: 'Action inconnue : ' + action });
  } catch (err) {
    return jsonResponse({ ok: false, error: String(err) });
  } finally {
    if (lock) {
      try { lock.releaseLock(); } catch (eLock) {}
    }
  }
}
