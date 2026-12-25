export interface Track {
  videoId: string;
  title: string;
  artists: string[];
  album?: string | null;
  duration: number;
  thumbnail?: string | null;
}

export interface PlayerState {
  queue: Track[];
  currentIndex: number;
  isPlaying: boolean;
  currentTime: number;
  updatedAt: string;
}

export interface PlayerSnapshot {
  queue: Track[];
  currentIndex: number;
  isPlaying?: boolean;
  currentTime?: number;
}
