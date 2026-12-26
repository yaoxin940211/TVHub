#!/bin/sh
# Run from a fresh, verified FFmpeg source directory. TVHub remuxes local inputs,
# probes video frames and never asks this build to open a network connection.
set -eu
case "$(uname -s)" in
  Linux) set -- --cc=musl-gcc --extra-ldflags=-static ;;
  Darwin) export MACOSX_DEPLOYMENT_TARGET=13.0; set -- --cc=clang ;;
  *) echo 'Unsupported build platform' >&2; exit 1 ;;
esac
./configure "$@" \
  --disable-autodetect --disable-network --disable-debug --disable-doc \
  --disable-ffplay --disable-x86asm --disable-shared --enable-static \
  --disable-everything --enable-ffmpeg --enable-ffprobe \
  --enable-protocol=file,pipe \
  --enable-demuxer=mov,mpegts,mpegtsraw,aac,flv,matroska,h264,hevc,avi,mpegvideo,mpegps \
  --enable-muxer=mp4,mov,mpegts,null \
  --enable-parser=h264,hevc,av1,vp8,vp9,mpeg4video,mpegvideo,aac,aac_latm,ac3,dca,mpegaudio,opus \
  --enable-decoder=h264,hevc,av1,vp8,vp9,mpeg4,mpeg2video,mpeg1video,flv,mjpeg,aac,aac_latm,ac3,eac3,mp3,mp2,opus,wrapped_avframe,pcm_s16le \
  --enable-bsf=aac_adtstoasc,extract_extradata,h264_mp4toannexb,hevc_mp4toannexb,av1_frame_merge,vp9_superframe \
  --enable-indev=lavfi --enable-filter=testsrc2,sine,format,aformat,scale,aresample \
  --enable-encoder=mpeg2video,aac,wrapped_avframe
make -j "${TVHUB_BUILD_JOBS:-3}" ffmpeg ffprobe
