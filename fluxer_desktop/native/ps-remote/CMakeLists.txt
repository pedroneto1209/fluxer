# SPDX-License-Identifier: AGPL-3.0-only
# fluxer-ps-remote: PlayStation Remote Play helper for the Fluxer desktop app.
# chiaki-ng is expected at ./chiaki-ng (fetched by scripts/fetch-chiaki.sh at a pinned commit).

cmake_minimum_required(VERSION 3.16)
project(fluxer-ps-remote C CXX)

set(CHIAKI_ENABLE_TESTS OFF CACHE BOOL "" FORCE)
set(CHIAKI_ENABLE_CLI OFF CACHE BOOL "" FORCE)
set(CHIAKI_ENABLE_GUI OFF CACHE BOOL "" FORCE)
set(CHIAKI_ENABLE_ANDROID OFF CACHE BOOL "" FORCE)
set(CHIAKI_ENABLE_BOREALIS OFF CACHE BOOL "" FORCE)
set(CHIAKI_ENABLE_SETSU OFF CACHE STRING "" FORCE)
set(CHIAKI_ENABLE_STEAMDECK_NATIVE OFF CACHE STRING "" FORCE)
set(CHIAKI_ENABLE_SPEEX OFF CACHE STRING "" FORCE)
set(CHIAKI_ENABLE_FFMPEG_DECODER OFF CACHE STRING "" FORCE)
set(CHIAKI_ENABLE_PI_DECODER OFF CACHE STRING "" FORCE)
set(CHIAKI_ENABLE_STEAM_SHORTCUT OFF CACHE BOOL "" FORCE)
set(CHIAKI_GUI_ENABLE_SDL_GAMECONTROLLER OFF CACHE BOOL "" FORCE)

add_subdirectory(chiaki-ng EXCLUDE_FROM_ALL)

add_executable(fluxer-ps-remote src/main.c)
target_link_libraries(fluxer-ps-remote chiaki-lib)
if(WIN32)
	target_link_libraries(fluxer-ps-remote iphlpapi ws2_32)
	# No console window when the desktop app starts it.
	if(MINGW)
		target_link_options(fluxer-ps-remote PRIVATE -static-libgcc)
	endif()
endif()
install(TARGETS fluxer-ps-remote RUNTIME DESTINATION bin)
