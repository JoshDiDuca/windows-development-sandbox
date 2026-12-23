# Runs inside the MSYS2 that build-git-runtime.mjs unpacked. Its settings come from the environment: RELEASE (3.6.10),
# MARK (what the DLL says its commit is), SOURCE (the checkout), BUILD (an empty folder), PATCH, OUT, PACKAGES (files,
# one per line), SOURCE_DATE_EPOCH.
set -e
# MSYS2 puts the arguments of its programs on their Windows command line, up to 32,767 characters: long enough to meet
# the fault this build repairs. This hands them over in memory instead.
[ "$MSYS" = nowincmdln ]
export LC_ALL=C

if [ ! -f /var/lib/git-runtime-tools ]; then
  pacman-key --init
  pacman-key --populate msys2
  pacman -Sy --noconfirm
  pacman -S --noconfirm --needed base-devel autotools cocom diffutils gettext-devel libiconv-devel make perl patch \
    zlib-devel libzstd-devel mingw-w64-cross-crt mingw-w64-cross-gcc mingw-w64-cross-zlib
  pacman -Scc --noconfirm || true
  gpgconf --homedir /etc/pacman.d/gnupg --kill all || true
  touch /var/lib/git-runtime-tools
fi
# The compiler, linker and Windows headers of Git's own SDK at the time of this runtime.
printf '%s\n' "$PACKAGES" | xargs pacman -U --noconfirm --needed

cd "$SOURCE"
patch -p1 --no-backup-if-mismatch -i "$PATCH"
(cd winsup && ./autogen.sh)

# The flags of MSYS2's own recipe (msys2-runtime/PKGBUILD). The prefix map only keeps this folder's name out of the DLL.
export CFLAGS="-O2 -pipe -ggdb -DCYGPORT_RELEASE_INFO=$RELEASE -ffile-prefix-map=$SOURCE=."
export CXXFLAGS="$CFLAGS"
cd "$BUILD"
# x86_64-pc-cygwin is what MSYS2's compiler calls itself; as x86_64-pc-msys the top configure builds nothing.
"$SOURCE/configure" --prefix=/usr --build=x86_64-pc-cygwin --sysconfdir=/etc --disable-dependency-tracking \
  --disable-doc --with-msys2-runtime-commit="$MARK"
make -j2 all-target-newlib MAKEINFO=true
make -j2 configure-target-winsup MAKEINFO=true
# All of it, not only the DLL: headers made during the build (globals.h) come with "all".
make -j2 -C x86_64-pc-cygwin/winsup/cygwin MAKEINFO=true
objcopy -g x86_64-pc-cygwin/winsup/cygwin/new-msys-2.0.dll "$OUT"
