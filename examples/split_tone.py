"""Synthetic input for the static source and flow viewers."""
import tilelang.ascend.language as T


@T.macro
def scale_row(samples, gain, scaled):
    with T.SimdVF():
        x = T.simd.vld(samples[0])
        g = T.simd.vld(gain[0])
        T.simd.vsts(scaled[0], T.simd.vmul(x, g))


@T.macro
def shift_row(samples, bias, shifted):
    with T.SimdVF():
        x = T.simd.vld(samples[0])
        b = T.simd.vld(bias[0])
        T.simd.vsts(shifted[0], T.simd.vadd(x, b))


@T.prim_func
def split_tone(
    Pixels: T.Tensor((8, 5, 64), "float32"),
    Gain: T.Tensor((64,), "float32"),
    Bias: T.Tensor((64,), "float32"),
    Scaled: T.Tensor((8, 5, 64), "float32"),
    Shifted: T.Tensor((8, 5, 64), "float32"),
):
    with T.Kernel(8) as block:
        gain = T.alloc_shared((64,), "float32")
        bias = T.alloc_shared((64,), "float32")
        samples = T.alloc_shared((64,), "float32")
        scaled = T.alloc_shared((64,), "float32")
        shifted = T.alloc_shared((64,), "float32")
        T.copy(Gain, gain)
        T.copy(Bias, bias)
        for row in T.serial(5):
            T.copy(Pixels[block, row, :], samples)
            scale_row(samples, gain, scaled)
            shift_row(samples, bias, shifted)
            T.copy(shifted, Shifted[block, row, :])
            T.copy(scaled, Scaled[block, row, :])
