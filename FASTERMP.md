# FasterMP dans Padock

FasterMP (anciennement traidy2222/sixm) est distinct de sixm.win. Ce profil utilise la [version p11.200](https://github.com/traidy2222/FasterMP/releases/tag/p11.200) du serveur Linux x64, protocole 11. Le port recommandé est **30120 UDP**. Ce trafic ne passe ni par Gate ni par le domaine HTTP de Dokploy.

## Rattacher une instance déjà préparée

Déployer le panel **et** l’agent à la même révision. En tant qu’administrateur, ouvrir **Créer un serveur → FasterMP**, choisir le nœud puis cliquer sur **Rattacher** dans la carte de l’instance existante. Ne pas utiliser le bouton de création en bas de page. Le rattachement :

- inscrit l’instance au compte de l’administrateur connecté, sans arrêter le conteneur ni lancer de téléchargement ;
- crée l’allocation correspondant au port déjà publié si elle manque et refuse les conflits ou un dépassement de capacité ;
- conserve les fichiers, la configuration, les ressources et le binaire local, même en cas de réparation.

La détection n’est pas un import de dossiers arbitraires. Elle cible les conteneurs préparés par l’administrateur portant les labels Padock, notamment `padock.fastermp-import=p11.200`, nommés `padock-<id>` (8 chiffres hexadécimaux), utilisant l’image du profil, l’utilisateur 1000:1000, un seul port UDP identique à l’intérieur et à l’extérieur, et le dossier de l’instance monté dans `/data`. Le binaire local doit être un fichier exécutable `/data/sixm-server`. Vérifier le chemin hôte `PADOCK_HOST_SERVERS_DIR` si la carte n’apparaît pas.

## Créer une instance neuve

Ajouter une allocation libre dans **Nœuds**. Choisir **FasterMP**, le nom, les ressources et le port puis créer et démarrer. L’image `ghcr.io/traidy2222/fastermp-server:p11.200` initialise les fichiers au premier lancement. Le profil impose le mode amis, le port, le nom au lancement et désactive la demande d’ouverture automatique du port au routeur. Le mode amis masque le serveur de l’annuaire, ce n’est pas une liste blanche.

Utiliser F9 puis `connect IP:PORT` dans le client FasterMP. Vérifier le pare-feu UDP et l’adresse du nœud si le domaine du panel est derrière un proxy.

## Sauvegardes

Arrêter le jeu avant de sauvegarder l’instance complète, notamment `data/`, `resources/`, les fichiers de configuration et les clés d’identité. Restreindre les droits fichiers, sauvegardes et SFTP. Le binaire officiel p11.200 ne reconnaît pas le paramètre personnalisé `server_saves`. Conserver les anciens fichiers `.save` séparément : leur présence sur disque ne garantit pas la restauration native de l’inventaire ou de l’argent.
